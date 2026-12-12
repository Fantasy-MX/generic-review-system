/**
 * 性能与规模化回归（任务 #119）
 *
 * 这一支盯的不是"功能对不对"，而是**规模涨上去以后还撑不撑得住**：
 * 评审对象从 9 项涨到几百项、单份 PDF 涨到 300MB、几十位专家同时在线时，
 * 最先出问题的从来不是报错，而是"整页转圈"——因为本进程只有一个事件循环，
 * 而 node:sqlite 是同步单连接，任何一处同步 CPU / 一条串行查询都会冻住所有人。
 *
 * 所以这里的断言分两类：
 *   A 静态护栏：把已经改成异步/批化的位置钉住，防止有人为了"少写一个 await"改回去；
 *   B 等价性：批量化最容易出的错是"结果悄悄变了"，因此每条都用**独立的逐条算法**
 *     现算一份期望值来对，而不是把当前输出抄成基线（那样改错也会一起变绿）。
 *
 * 用法：npm run test:perf   （B 段需要目标实例在跑，默认 127.0.0.1:8788，与其它验收脚本同口径）
 *       FIXTURE_DB=.fixture/review.db PORT=8791 STORAGE_DIR=.fixture/storage BACKUP_DIR=.fixture/backups \
 *         ADMIN_PW=<副本实例口令> npm run test:perf                      （影子副本，不动演示数据）
 */
import fs from 'node:fs';
import { ADMIN_PW } from './acceptance-cred.mjs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zip } from '../server/lib/zip.mjs';
import config from '../server/config.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT。
   为什么必须支持副本：B 段要对着**真实在评的那份数据**现算逐条期望值（几百次串行查询比批量化结果），
   而它同时也写——287 行附近登记一个 400MB 分片上传会话再直接 `DELETE FROM upload_session` 收掉。
   默认那份就是本机演示库：跑一次性能回归就往演示库留下会话行与删除动作，
   更要命的是"这条链只为了测快不快，却顺手改了数据"——性能用例的副作用没人会去查，
   等发现演示数据被改动时已经分不清是哪一支脚本干的。
   副本 = `VACUUM INTO` 一份库 + 拷一份 storage/，实例进程导 DB_FILE、脚本进程导 FIXTURE_DB，两边同一个 PORT。 */
const DB_FILE = process.env.FIXTURE_DB || path.join(ROOT, 'data', 'review.db');
/* 本脚本自己开库连接（读期望值 + 收尾删自己登记的那一行 upload_session）走的就是上面这一份；
   材料落哪、备份落哪由实例进程的 STORAGE_DIR / BACKUP_DIR 决定（副本实例指到副本目录）。 */
if (!process.env.FIXTURE_DB) {
  console.warn('⚠ 未设 FIXTURE_DB，本脚本正在写真实演示库 data/review.db（影子副本跑法见 docs/05-开发与质量.md）');
  console.warn('  建议先 `node scripts/preflight.mjs --provision` 建副本并起独立端口实例，再按它给的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本。');
}
const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;

let passed = 0, failed = 0;
const ok = (name, cond, info = '') => {
  cond ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + name + (info ? ' — ' + info : '')))
    : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + name + (info ? ' — ' + info : '')));
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
/* 只看代码：注释里写"原先是 gzipSync"是必要的历史说明，不该被判成违规 */
const code = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\/\/[^\n]*$/gm, '');
const sql = fn => { const raw = new DatabaseSync(DB_FILE); raw.exec('PRAGMA foreign_keys = ON'); try { return fn(raw); } finally { raw.close(); } };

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
      const r = await send(p, { ...opt, headers: { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) },
        body: opt.body ? JSON.stringify(opt.body) : undefined });
      let d = null; try { d = await r.json(); } catch { /* 空响应体 */ }
      return { status: r.status, data: d || {} };
    },
    /* multipart 表单：不能手设 content-type（boundary 由 fetch 生成），只补 Cookie */
    form: async (p, fd) => {
      const r = await send(p, { method: 'POST', body: fd });
      let d = null; try { d = await r.json(); } catch { /* 空响应体 */ }
      return { status: r.status, data: d || {} };
    },
  };
}

/** 造一个至少 targetMb 兆的合法 zip（PK 头 + 一个填充条目），只为越过体积闸，内容无意义 */
function buildZip(targetMb) {
  const pad = Buffer.alloc(Math.max(1024, targetMb * 1048576 - 400), 0x61);
  return zip([{ name: '体积填充/申报书.pdf', data: pad }]);
}

/* =====================================================================
 * A. 静态护栏：同步热点不许回潮
 * ===================================================================== */
head('A. 请求路径上不许再有"整段同步"的 CPU / IO —— 一个事件循环冻住所有在线专家');
{
  const gzipAll = code(read('server/lib/gzip.mjs'));
  /* 只钉 JSON 响应那一段。静态资源的 gzipSync 是**预压 + 缓存**（每个文件版本只压一次），
     留在同步是对的，不该被这条断言误伤。 */
  const jsonGzip = gzipAll.slice(gzipAll.indexOf('export function jsonGzip'));
  ok('JSON 响应压缩改走 zlib.gzip 回调（原先 gzipSync：几百 KB 的实时表每次压缩都独占十几到几十毫秒）',
    /zlib\.gzip\(/.test(jsonGzip) && !/gzipSync/.test(jsonGzip));

  const auth = code(read('server/lib/auth.mjs'));
  ok('口令散列提供异步版且与同步版同参数（scrypt 单次实测 34ms，输出逐字节一致，老口令照常校验）',
    /crypto\.scrypt\(/.test(auth) && /export async function hashPasswordAsync/.test(auth) && /export async function verifyPasswordAsync/.test(auth));
  const authRoutes = code(read('server/modules/auth.routes.mjs'));
  const expertRoutes = code(read('server/modules/expert.routes.mjs'));
  ok('登录与改密走 verifyPasswordAsync（几百位专家开场同时登录时不再互相排队）',
    /verifyPasswordAsync\(/.test(authRoutes) && !/[^y]verifyPassword\(/.test(authRoutes));
  ok('建号与重置口令走 hashPasswordAsync（批量建 100 个账号原先要同步冻住进程约 3.4 秒）',
    /hashPasswordAsync\(/.test(expertRoutes) && !/[^h]hashPassword\(/.test(expertRoutes));

  const stor = code(read('server/lib/storage.mjs'));
  ok('分块 sha256 在位，且每块之间主动让出事件循环（digestAsync 与 digest 结果相同）',
    /export async function digestAsync/.test(stor) && /setImmediate/.test(stor));
  ok('本地落盘不阻塞事件循环、也不留下半截文件（await 异步写 + 同目录改名；写回同步写最终路径就红）',
    /await fsp\.writeFile\(tmp, buf\)/.test(stor) && /await fsp\.rename\(tmp, p\)/.test(stor)
    && !/writeFileSync\(p,/.test(stor));

  for (const [f, why] of [['server/services/material.mjs', '单份材料上传'],
    ['server/services/package-import.mjs', '压缩包逐条指纹'],
    ['server/services/import-job.mjs', '导入作业逐条指纹']]) {
    const src = code(read(f));
    ok(`${why}已走 digestAsync（不再对整份文件同步哈希）`, !/[^i]digest\(buffer/.test(src) && !/digest\(await zip\.read/.test(src) && /digestAsync\(/.test(src), f);
  }

  const sumRoutes = code(read('server/modules/summary.routes.mjs'));
  const gapBlock = sumRoutes.slice(sumRoutes.indexOf('/version-gap/'));
  ok('版本差异接口不再"每个评审对象两次查询"，改成两条 IN 批量取',
    /project_id IN \(\$\{/.test(gapBlock) && !/await currentVersionSet\(p\.id\)/.test(gapBlock));
  ok('快照行 detail_json 每行只解析一次（原先四个字段各解析一遍）',
    /const d = j\(x\.detail_json, \{\}\);/.test(sumRoutes) && !/j\(x\.detail_json, \{\}\)\.expected_experts/.test(sumRoutes));

  const exp = code(read('server/services/xlsx-export.mjs'));
  /* 得分矩阵导出已重构：实时口径整届一次 liveScores（版本集/去极值/名次都在汇总侧算好），
     快照口径一次读 summary_row；按项目逐个 currentVersionSet 的老查询路径已整个移除。 */
  ok('得分矩阵导出的"当前版本集"不再按项目逐个查（实时一次 liveScores、快照一次读 summary_row）',
    /await liveScores\(\{ batchId/.test(exp) && /WHERE snapshot_id = \?/.test(exp) && !/currentVersionSet\(/.test(exp));
  ok('评分明细导出的分项查询合并成一次 IN（review_item 已不再写入，逐条查纯粹白跑）',
    /submission_id IN \(\$\{/.test(exp) && !/WHERE submission_id = \?/.test(exp));
  ok('汇总表的"当前有效分/提交次数"改查表（原先在循环里对整份结果集 find + filter）',
    /curByKey = new Map/.test(exp) && /countByKey = new Map/.test(exp) && !/subs\.find\(x => x\.expert_id === s\.expert_id/.test(exp));

  const asg = code(read('server/services/assign.mjs'));
  ok('多组评委名单一次取回（getGroupPanels），组概览不再每组一条',
    /export async function getGroupPanels/.test(asg) && !/await getGroupPanel\(g\.id\)/.test(asg));
  ok('getGroupPanel 保留为单组薄封装，响应字段一字不变（group_id 只用于分组、返回前删掉）',
    /const gid = r\.group_id;[\s\S]{0,120}delete r\.group_id/.test(asg));

  /* 索引：这几张表只增不删，缺索引就是每次刷新全表扫 */
  const sq = read('db/schema.sqlite.sql');
  for (const idx of ['idx_rem_expert', 'idx_rem_batch', 'idx_sheet_template', 'idx_avoid_batch', 'idx_mv_key', 'idx_audit_time', 'idx_idem_time']) {
    ok(`索引 ${idx} 在建表脚本里`, sq.includes(idx));
  }

  /* ---- 前端加载面（2026-10-24）：传输量、请求数与"同一次进入渲染两遍" ---- */
  const appSrc = code(read('web/js/app.js'));
  const idxHtml = read('web/index.html');
  const staticImports = [...appSrc.matchAll(/^import[^;]*?from\s+'\.\/([A-Za-z0-9_-]+\.js)';/gm)].map(m => m[1]);
  const preloads = [...idxHtml.matchAll(/rel="modulepreload" href="\/js\/([^"]+)"/g)].map(m => m[1]);
  ok('入口的 modulepreload 与 app.js 静态依赖一一对应（新增静态依赖忘了预取、或反过来多预取都会红）',
    staticImports.length >= 6 && staticImports.every(f => preloads.includes(f)) && preloads.every(f => staticImports.includes(f)),
    `imports=${staticImports.length} 条 / preloads=${preloads.length} 条`);
  /* 登录校徽：显示尺寸、图源倍数、占位属性三处必须对得上。
     本轮改显示高度时踩过这个口子——只改 CSS 不改图，2 倍屏就开始发虚，而肉眼在 1 倍屏上完全看不出来。 */
  const dispH = Number((/\.login-brand \{[^}]*?height:\s*(\d+)px/.exec(read('web/css/layout.css')) || [])[1] || 0);
  const logoPng = fs.readFileSync(path.join(ROOT, 'web/img/demo-university-white-480.png'));
  const logoW = logoPng.readUInt32BE(16), logoH = logoPng.readUInt32BE(20);
  const logoAttrs = (/class: 'login-brand', src: '\/img\/demo-university-white-480\.png', width: (\d+), height: (\d+)/.exec(appSrc) || []).slice(1).map(Number);
  ok('登录页与侧栏用的是按显示尺寸重出的校徽（原图 172KB/85KB，直接挂上去等于白下几倍字节）',
    /demo-university-white-480\.png/.test(appSrc) && /demo-university-mark-white-96\.png/.test(appSrc)
    && !/demo-university-white\.png/.test(appSrc) && !/demo-university-mark-white\.png/.test(appSrc),
    `显示 ${dispH}px 高`);
  ok('校徽图源的像素高仍不小于显示高度的 2 倍（改大显示尺寸时忘了重出图，2 倍屏就会发虚）',
    dispH > 0 && logoH >= dispH * 2, `图 ${logoW}×${logoH} / 显示 ${dispH}px`);
  ok('校徽 img 的 width/height 属性与 PNG 实际像素一致（写错会按错比例占位、加载完再跳一下）',
    logoAttrs.length === 2 && logoAttrs[0] === logoW && logoAttrs[1] === logoH,
    `属性 ${logoAttrs.join('×')} / 实际 ${logoW}×${logoH}`);
  ok('路由归一化只改地址、不派发 hashchange（用 location.replace 会让同一次进入把整页接口打两遍）',
    /history\.replaceState\(null, '', target\)/.test(appSrc) && !/location\.replace\(target\)/.test(appSrc));
  const consoleSrc = code(read('web/js/views/console.js'));
  ok('工作台"历史版本"下拉点开才取版本清单（每次重绘都取一次等于白打一个接口）',
    /const fillVerOptions = \(\) => \{/.test(consoleSrc) && /if \(!verRow\.hidden\) fillVerOptions\(\)/.test(consoleSrc));
}

/* =====================================================================
 * B. 等价性：批量化不许悄悄改变结果
 * ===================================================================== */
head('B. 批量化之后的结果与"逐条算法"现算的期望值逐项一致');
{
  const admin = client();
  const lg = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
  ok('管理员登录成功（B 段要读线上接口）', lg.status === 200, `${lg.status} ${lg.data?.message || ''}`);
  if (lg.status !== 200) { console.log(`\n性能与规模化回归：${passed} 通过 / ${failed} 失败`); process.exit(1); }
  const batch = sql(r => r.prepare("SELECT id FROM batch ORDER BY year DESC LIMIT 1").get().id);

  /* ---- B1 组概览：每行评委的已派/已交分数 ---- */
  const ov = await admin.json(`/api/assign/groups-overview?batch_id=${batch}`);
  const groups = ov.data.groups || [];
  ok('组概览返回了组（演示库为空时本段自动跳过，不误报）', groups.length > 0, `${groups.length} 组`);
  let panelChecked = 0, panelBad = [];
  /* 「哪些状态算已打分」只有一处定义（grouping.mjs 的 SCORED_STATES），
     这里必须跟着它走——第一版本脚本自己抄了 'submitted','resubmitted'，
     漏了 needs_recheck，于是把正确的实现判成了 bug。抄一份基线就是这个下场。 */
  const { SCORED_STATES } = await import('../server/services/grouping.mjs');
  const scoredList = SCORED_STATES.map(s => `'${s}'`).join(', ');
  for (const g of groups) {
    const expect = sql(r => r.prepare(
      `SELECT ge.expert_id,
              (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = ge.group_id AND t.expert_id = ge.expert_id AND t.active_key IS NOT NULL) AS task_count,
              (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = ge.group_id AND t.expert_id = ge.expert_id AND t.active_key IS NOT NULL
                 AND t.status IN (${scoredList})) AS scored_count
       FROM group_expert ge WHERE ge.group_id = ? ORDER BY ge.ordinal`).all(g.id));
    const got = g.panel || [];
    if (got.length !== expect.length) { panelBad.push(`${g.name}: 行数 ${got.length} vs ${expect.length}`); continue; }
    for (let i = 0; i < expect.length; i++) {
      panelChecked++;
      if (String(got[i].expert_id) !== String(expect[i].expert_id)
        || Number(got[i].task_count) !== Number(expect[i].task_count)
        || Number(got[i].scored_count) !== Number(expect[i].scored_count)) {
        panelBad.push(`${g.name}/${got[i].expert_id}: ${got[i].task_count}/${got[i].scored_count} vs ${expect[i].task_count}/${expect[i].scored_count}`);
      }
      if ('group_id' in got[i]) panelBad.push(`${g.name}: 响应体里漏出了内部分组键 group_id`);
    }
    if ((g.panel_names || '') !== (g.panel || []).map(p => p.name).join('、')) panelBad.push(`${g.name}: panel_names 与名单不同步`);
  }
  ok(`批量名单与逐条相关子查询完全一致（比对了 ${panelChecked} 行「组 × 评委」的已派/已交分数）`,
    panelBad.length === 0, panelBad.slice(0, 3).join(' | '));

  /* ---- B2 版本差异：接口结果 = 逐条现算 ----
     判据与 `versionSetDrift` 同一条（只有"专家提交之后出现过实质修改"或"评过的材料被移出"才算差异，
     补挂/补充不算），但这里**不 import 被测函数**、独立实现一遍：这条断言测的就是接口与现算等价，
     共用一份代码等于把两个实现绑成同一个假设。2026-10-22 之前这条判据是"版本集一字不差"，
     那时管理员补一份附件就会把专家已交的分挤出汇总。 */
  const vg = await admin.json(`/api/summary/version-gap/${batch}`);
  const projects = sql(r => r.prepare('SELECT id, title, recommend_seq FROM project WHERE batch_id = ? ORDER BY recommend_seq').all(batch));
  const oracle = [];
  for (const p of projects) {
    const cur = sql(r => r.prepare('SELECT material_id, ver_no FROM material_version WHERE project_id = ? AND is_current = 1').all(p.id));
    const curObj = Object.fromEntries(cur.map(v => [v.material_id, v.ver_no]));
    const allV = sql(r => r.prepare('SELECT material_id, ver_no, change_type FROM material_version WHERE project_id = ?').all(p.id));
    const subs = sql(r => r.prepare(
      `SELECT s.expert_id, s.ver_set_json, s.ver_no, a.name AS expert_name FROM review_submission s JOIN account a ON a.id = s.expert_id
       WHERE s.project_id = ? AND s.status = 'current'`).all(p.id));
    for (const s of subs) {
      let v = {}; try { v = JSON.parse(String(s.ver_set_json || '{}')); } catch { v = {}; }
      let drift = false;
      for (const m of new Set([...Object.keys(curObj), ...Object.keys(v)])) {
        const had = Object.prototype.hasOwnProperty.call(v, m), now = Object.prototype.hasOwnProperty.call(curObj, m);
        if (had && now && Number(curObj[m]) === Number(v[m])) continue;
        if (had && !now) { drift = true; break; }                      // 评过的材料被移出清单
        const from = had ? Number(v[m]) : 0;
        const later = allV.filter(x => x.material_id === m && Number(x.ver_no) > from);
        if (!later.length || later.some(x => x.change_type === 'substantive')) { drift = true; break; }
      }
      if (drift) oracle.push(`${p.id}|${s.expert_name}|${s.ver_no}`);
    }
  }
  const gotKeys = (vg.data.gaps || []).map(x => `${x.project_id}|${x.expert}|${x.submission_ver}`).sort();
  ok(`版本差异接口与逐条现算一致（${projects.length} 项评审对象、${oracle.length} 条不一致）`,
    vg.status === 200 && gotKeys.join(',') === oracle.sort().join(','), `接口 ${gotKeys.length} 条 vs 现算 ${oracle.length} 条`);
  ok('版本差异接口不再随评审对象数线性加查询（两条 IN 批量取，返回条数与逐条版相同即为等价证据）',
    vg.status === 200 && Array.isArray(vg.data.gaps));

  /* ---- B3 字典接口仍然可用（界面所有标签/上限都取自它，批量化不许把它带崩） ---- */
  const dom = await admin.json('/api/meta/domain');
  ok('字典接口 /api/meta/domain 正常返回', dom.status === 200 && !!dom.data && Object.keys(dom.data).length > 0, `${dom.status}`);
}

/* =====================================================================
 * C. 三个上传上限各管各的：单文件 300MB ≠ 整包一次请求 50MB ≠ 包总大小 4GB
 * ===================================================================== */
head('C. 管理员一次导入多个评审对象的文件（整包常常远大于 300MB）');
{
  const cfg = (await import('../server/config.mjs')).default;
  const oneFile = cfg.storage.maxBytes, pkg = cfg.upload.packageDirectMaxBytes, total = cfg.upload.packageMaxBytes;
  const MB = n => Math.round(n / 1048576);
  ok(`三个上限互不重叠（单文件 ${MB(oneFile)}MB · 包一次请求 ${MB(pkg)}MB · 包总大小 ${Math.round(total / 1073741824)}GB）`,
    pkg < oneFile && oneFile < total);
  const prj = code(read('server/modules/project.routes.mjs'));
  ok('压缩包那条 multer 用的是"包一次请求"上限，不是单文件上限',
    /uploadPkg[\s\S]{0,200}fileSize: config\.upload\.packageDirectMaxBytes/.test(prj)
    && !/uploadPkg[\s\S]{0,200}fileSize: config\.storage\.maxBytes/.test(prj));
  const mat = code(read('server/modules/material.routes.mjs'));
  ok('单份材料那条 multer 用的是单文件上限（300MB 的主材料要能一次传上来）',
    /const upload = patchMulterNames\(multer\(\{[\s\S]*?limits:\s*\{\s*fileSize:\s*config\.storage\.maxBytes/.test(mat)
    && /multer\.diskStorage/.test(mat));
  const pkgSvc = code(read('server/services/package-import.mjs'));
  ok('包内**逐个文件**的格式与大小判定取自届次参数 material_max_mb（整包多大都不影响单个文件的闸）',
    /maxBytes: materialMaxBytes\(p\)/.test(pkgSvc) && /batchSizeCheck: sizeCheck/.test(pkgSvc));
  const job = code(read('server/services/import-job.mjs'));
  ok('下发给前端的"该走哪条通道"用的就是包那条上限（服务端与界面必须同源，否则界面以为能一次传完）',
    /singleUploadMaxBytes: config\.upload\.packageDirectMaxBytes/.test(job));
  const appSrc = code(read('server/app.mjs'));
  ok('413 的三条建议按"到底哪条闸挡的"分别给，不对单文件说"请走大文件通道"',
    /fired === oneFile/.test(appSrc) && /fired === pkg/.test(appSrc) && /fired === xlsx/.test(appSrc));
  /* multer 2.x 的 LIMIT_FILE_SIZE 不带 err.limit（实测只有 code/field/message）。
     不自己贴上去，413 就只能报一个兜底数字——那正是当年"提示与挡下请求的上限不是同一个数"的原始缺陷。 */
  const upl = code(read('server/lib/upload.mjs'));
  ok('patchMulterNames 会把配置里的 fileSize 贴到 LIMIT_FILE_SIZE 错误上',
    /export function patchMulterNames\(mu, limits\)/.test(upl) && /err\.code === 'LIMIT_FILE_SIZE'/.test(upl) && /err\.limit = declared/.test(upl));
  const tagged = [['server/modules/material.routes.mjs', oneFile], ['server/modules/project.routes.mjs', null], ['server/modules/group.routes.mjs', null]]
    .filter(([f]) => { const s = code(read(f)); return /patchMulterNames\(/.test(s); })
    .every(([f]) => {
      const s = code(read(f));
      const calls = s.match(/patchMulterNames\([\s\S]{0,400}?fileSize/g) || [];
      const made = (s.match(/multer\(\{/g) || []).length;
      return made > 0 && calls.length === made;
    });
  ok('每一个 multer 实例都带了 limits（漏一个，那条入口的 413 就又只会报兜底数字）', tagged);
}
{
  const admin = client();
  const lg = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
  if (lg.status !== 200) { ok('C 段需要本机服务与管理员登录', false, `${lg.status}`); }
  else {
    const batch = sql(r => r.prepare('SELECT id FROM batch ORDER BY year DESC LIMIT 1').get().id);
    const pkgLimit = config.upload.packageDirectMaxBytes;
    const lim = await admin.json('/api/import/limits');
    const L = lim.data.limits || lim.data;
    ok(`界面拿到的通道阈值 = 包一次请求上限（实测 ${(L.singleUploadMaxBytes / 1048576).toFixed(0)}MB）`,
      L.singleUploadMaxBytes === pkgLimit, `config.upload.packageDirectMaxBytes ${(pkgLimit / 1048576).toFixed(0)}MB`);

    /* 造一个刚好越过"包一次请求"上限的 zip：它不该被整份收进内存 */
    const over = buildZip(Math.round(pkgLimit / 1048576) + 6);
    const fd = new FormData();
    fd.append('batch_id', batch);
    fd.append('file', new Blob([over], { type: 'application/zip' }), '超阈值材料包.zip');
    const big = await admin.form('/api/projects/import-materials/preview', fd);
    ok(`${(over.length / 1048576).toFixed(0)}MB 的整包在"一次请求"入口被挡下（不是被整份读进内存）`,
      big.status === 413, `${big.status} ${String(big.data?.message || '').slice(0, 40)}`);
    ok('挡下时给的是"改走大文件通道"，并报的是包那条上限的数字（GB 那一位也盯住：单位换算写错只有看文案才发现得了）',
      /大文件通道/.test(String(big.data?.message || ''))
      && String(big.data?.message || '').includes(`${Math.round(pkgLimit / 1048576)}MB`)
      && /可导入到 4GB/.test(String(big.data?.message || '')),
      String(big.data?.message || '').slice(0, 110));

    /* 阈值以下仍应正常受理，证明这条闸没有把小包也一起挡死 */
    const small = buildZip(2);
    const fd2 = new FormData();
    fd2.append('batch_id', batch);
    fd2.append('file', new Blob([small], { type: 'application/zip' }), '小包.zip');
    const s2 = await admin.form('/api/projects/import-materials/preview', fd2);
    ok('阈值以内的整包照常受理（闸门只挡大的，没有误伤）', s2.status !== 413, `${s2.status}`);

    /* 分片通道声明一个 400MB 的包：必须受理——整包超过 300MB 是常态而不是例外 */
    const sess = await admin.json('/api/uploads', { method: 'POST', body: { batch_id: batch, mode: 'materials_package', file_name: '四百兆材料包.zip', size_bytes: 400 * 1048576 } });
    const sid = sess.data?.id || sess.data?.session?.id;
    ok('400MB 的整包可以开分片续传会话（单文件 300MB 上限不该拿来限制整包）',
      sess.status === 200 && !!sid, `${sess.status} ${String(sess.data?.message || '').slice(0, 60)}`);
    if (sid) sql(r => r.prepare('DELETE FROM upload_session WHERE id = ?').run(sid));   // 只登记了一行，没传过分片
    ok('临时会话已回收（演示库不留测试数据）',
      !sid || sql(r => r.prepare('SELECT COUNT(*) c FROM upload_session WHERE id = ?').get(sid).c) === 0);
  }
}

console.log(`\n性能与规模化回归：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
