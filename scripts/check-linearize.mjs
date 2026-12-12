/**
 * PDF 线性化（Fast Web View）入库链验收。
 *
 * 验的是三件事：
 *   ① 三条材料入口（单份上传 / 同名覆盖 / Word 的 PDF 伴生件）都真的做了线性化，
 *      并且 sha256 / storage_key / size_bytes 记的都是**最终落盘那份字节**（备份清单靠这个对齐）；
 *   ② 任何一条兜底路径（开关关、体积超上限、命令不存在、超时、非零退出、输出空、输出不是 PDF）
 *      都**静默退回原文件且上传仍然成功**，同时把"为什么没做"留在响应与留痕里；
 *   ③ 幂等：已经线性化过的字节（恢复历史版本那条路会把旧对象的字节重新喂进来）不重复处理、不产生新字节。
 *
 * 为什么本脚本要自己再起一次性实例：PDF_LINEARIZE_* 四个开关在 server/config.mjs 里**只在进程启动时
 * 读一次**，一个跑着的实例改不了自己的配置；而"关 / 上限挡下 / 命令没装 / 超时 / 非零退出"这几条
 * 各自需要一套不同的组合。每台实例都拿着**自己那份 VACUUM INTO 的库副本 + 自己一份独立的空 storage**，
 * 用完连目录一起删——演示库 data/review.db、仓库里的 storage/、8788 那台演示实例一个字都不动，
 * 副本实例的业务表也不会被本脚本改动（全量回归末尾那条"业务数据漂移"核对因此不会因本条变红）。
 *
 * 本机没有装 qpdf，所以成功路径用**桩命令**真打：不是打桩断言"有没有被调用"，而是让服务端真的
 * spawn 一个外部进程、真的换一次字节、真的重算一遍 sha256。桩用 `node + .mjs` 而不是 .cmd：
 * Windows 上 Node 的 execFile 拉 .cmd 直接 EINVAL（CVE-2024-27980 的修复后果），那样连"成功路径"
 * 都制造不出来——这也是 PDF_LINEARIZE_CMD 允许写成"命令 + 前置参数"这一形态的唯一原因。
 *
 * 用法（影子副本跑法，口令只经环境变量、绝不落文件）：
 *   TAAR_FIXTURE_DIR=<临时目录> FIXTURE_PORT=8871 ADMIN_PW=<口令> node scripts/preflight.mjs --provision
 *   FIXTURE_DB=<provision 给的副本路径> PORT=<同端口> STORAGE_DIR=<...> BACKUP_DIR=<...> \
 *   ADMIN_PW=<口令> node scripts/check-linearize.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { zip } from '../server/lib/zip.mjs';
import { signatureProblem } from '../server/lib/file-signature.mjs';
import { ADMIN_PW } from './acceptance-cred.mjs';
import { resolveFixtureDb, isDemoDb, ROOT } from './common.mjs';

const TAG = String(Date.now()).slice(-6);
const KB = 1024, MB = 1048576;
const SRC_DB = resolveFixtureDb();
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** 'exit' 事件里不能 await，同步等一会儿用这个（Windows 上删被占用目录要重试） */
const waitSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 等不到就往下走 */ } };
const shaHex = buf => crypto.createHash('sha256').update(buf).digest('hex');
/** 环境变量里"没设"与"设成字符串 undefined"是两回事：这里一律按没设处理，回落到代码里的默认值 */
const cleanEnv = base => {
  const e = { ...base };
  for (const k of ['PDF_LINEARIZE', 'PDF_LINEARIZE_CMD', 'PDF_LINEARIZE_MAX_MB', 'PDF_LINEARIZE_TIMEOUT_MS',
    'TAAR_STUB_FLAG', 'TAAR_STUB_MODE', 'TAAR_STUB_MODE_FILE']) delete e[k];
  return e;
};

let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  cond ? (pass++, console.log(`  ✔ ${name}${info ? ' — ' + info : ''}`))
    : (fail++, console.log(`  ✘ ${name}${info ? ' — ' + info : ''}`));
};
const section = t => console.log(`\n—— ${t} ——`);

/* 本脚本只**读**这份源库（每台实例各 VACUUM INTO 一份自己的副本），所以不打"即将写演示库"的警告；
   但要如实说清楚读的是哪一份——读错库的绿比读错库的红更难查。 */
console.log(`线性化验收：源库（只读）${SRC_DB}`);

/* =====================================================================
 * 桩命令：行为照 `qpdf --linearize in out` 的约定
 * ===================================================================== */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-lin-check-'));
const STUB = path.join(TMP, 'qpdf-stub.mjs');
fs.writeFileSync(STUB, `/* qpdf 桩：被 server/services/material.mjs 真 spawn，只在回归里用 */
import fs from 'node:fs';
const argv = process.argv.slice(2);
const log = s => { if (process.env.TAAR_STUB_FLAG) { try { fs.appendFileSync(process.env.TAAR_STUB_FLAG, s + '\\n'); } catch { /* 桩自己写不下日志，不该改变被测行为 */ } } };
let mode = process.env.TAAR_STUB_MODE || 'ok';
if (process.env.TAAR_STUB_MODE_FILE) { try { mode = fs.readFileSync(process.env.TAAR_STUB_MODE_FILE, 'utf8').trim() || mode; } catch { /* 认不出就按默认 */ } }
log('CALL mode=' + mode + ' argv=' + JSON.stringify(argv));
const [flag, inF, outF] = argv;
if (flag !== '--linearize' || !inF || !outF) { log('BAD-CONTRACT'); process.exit(2); }
if (mode === 'fail') process.exit(7);                                   /* 非零退出：材料没问题，只是这一份没做成 */
if (mode === 'slow') { const t = Date.now(); while (Date.now() - t < 4000) { /* 占着不放，让被测方的超时闸真撞一次 */ } }
const buf = fs.readFileSync(inF);
if (mode === 'empty') { fs.writeFileSync(outF, Buffer.alloc(0)); process.exit(0); }
if (mode === 'garbage') { fs.writeFileSync(outF, Buffer.from('这一份根本不是 PDF', 'utf8')); process.exit(0); }
/* ok：在前 1024 字节内插入 /Linearized 1，其余字节原样。与 qpdf 一样是个确定性函数——
   同一份输入两次跑出来必须逐字节相同，否则"重复线性化结果稳定"这条断言就无从谈起。 */
if (!buf.subarray(0, Math.min(buf.length, 2048)).toString('latin1').includes('/Linearized')) {
  const nl = buf.indexOf(0x0A);
  const at = nl > 4 && nl < 1024 ? nl + 1 : 8;
  fs.writeFileSync(outF, Buffer.concat([buf.subarray(0, at), Buffer.from('/Linearized 1 ', 'latin1'), buf.subarray(at)]));
} else {
  fs.writeFileSync(outF, buf);
}
process.exit(0);
`, 'utf8');

/* =====================================================================
 * 一次性实例
 * ===================================================================== */
const client = base => {
  const jar = new Map();
  const send = async (p, opt = {}) => {
    const headers = { ...(opt.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, { ...opt, headers });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = s.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  return {
    async json(p, opt = {}) {
      const isForm = opt.body instanceof FormData;
      const body = isForm || opt.body === undefined ? opt.body : JSON.stringify(opt.body);
      const headers = { ...(isForm || opt.body === undefined ? {} : { 'content-type': 'application/json' }), ...(opt.headers || {}) };
      const r = await send(p, { ...opt, body, headers });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
  };
};

const dbRow = (file, sql, ...params) => {
  const raw = new DatabaseSync(file, { readOnly: true });
  try { return raw.prepare(sql).get(...params); } finally { raw.close(); }
};

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

const instances = [];
/**
 * 起一台一次性实例：自己的库副本 + 自己的空 storage + 自己的备份仓与日志，全在 $TEMP 下。
 * 四个开关一律显式给（不继承调用方 shell 里的同名变量），否则"这一台测的到底是哪个组合"事后说不清。
 */
async function startInstance(label, cfg = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, `ins-${label}-`));
  const dbFile = path.join(dir, 'review.db');
  const src = new DatabaseSync(SRC_DB, { readOnly: true });
  try { src.prepare('VACUUM INTO ?').run(dbFile); } finally { src.close(); }
  const storageDir = path.join(dir, 'storage'), backupDir = path.join(dir, 'backups'), logsDir = path.join(dir, 'logs');
  for (const d of [storageDir, backupDir, logsDir]) fs.mkdirSync(d, { recursive: true });
  const port = await freePort();
  const env = {
    ...cleanEnv(process.env),
    PORT: String(port), BIND_HOST: '127.0.0.1', NODE_ENV: 'local',
    DB_FILE: dbFile, STORAGE_DIR: storageDir, BACKUP_DIR: backupDir,
    ERROR_LOG_FILE: path.join(logsDir, 'errors.log'), AUDIT_FALLBACK_FILE: path.join(logsDir, 'audit-fallback.jsonl'),
    AUTH_SECRET: crypto.randomBytes(32).toString('hex'),    // 每台一把随机值：不复用、不落文件
    BACKUP_ENABLED: 'off', SEED_ON_START: 'false',
    PDF_LINEARIZE: 'on', PDF_LINEARIZE_CMD: 'qpdf', PDF_LINEARIZE_MAX_MB: '80', PDF_LINEARIZE_TIMEOUT_MS: '60000',
    ...cfg,
  };
  const logFile = path.join(logsDir, 'instance.log');
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], { cwd: ROOT, env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const base = `http://127.0.0.1:${port}`;
  const inst = { label, dir, dbFile, storageDir, logsDir, port, base, child, logFile,
    flag: env.TAAR_STUB_FLAG || '', modeFile: env.TAAR_STUB_MODE_FILE || '', admin: client(base) };
  instances.push(inst);
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    await sleep(200);
    try { const r = await fetch(`${base}/api/health`); up = r.ok && (await r.json().catch(() => null))?.ok === true; } catch { /* 还没起来 */ }
  }
  if (!up) {
    const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').replace(/\s+/g, ' ').slice(-160) : '';
    throw new Error(`实例 ${label} 30 秒内没起来（端口 ${port}）${tail ? `｜日志末尾：${tail}` : ''}`);
  }
  const lg = await inst.admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
  if (lg.status !== 200) throw new Error(`实例 ${label} 管理员登录失败：${lg.status} ${lg.data?.message || ''}`);
  const code = `LIN${TAG}${label}`.slice(0, 16).toUpperCase();
  const bt = await inst.admin.json('/api/batches', { method: 'POST', body: {
    year: 2099, code, name: `线性化验收 ${label} ${TAG}`, level: '校级',
    review_start: '2099-03-01T09:00', review_end: '2099-04-01T18:00' } });
  inst.batchId = bt.data?.id || '';
  /* 应答的确实是这一台：本实例建的那个唯一 code 必须落在**本实例自己那份库副本**里。
     端口被残留实例占着时环境参数全是别人的，那种绿一句不值。 */
  inst.mine = !!inst.batchId && dbRow(dbFile, 'SELECT id FROM batch WHERE code = ?', code)?.id === inst.batchId;
  if (!inst.mine) throw new Error(`实例 ${label} 身份核验失败：端口 ${port} 上应答的不是这一台（届次 ${code} 没落进 ${dbFile}）`);
  return inst;
}

function stopInstance(inst) {
  try { inst.child.kill(); } catch { /* 收不掉就算了，本脚本不强杀别人的进程 */ }
  for (let i = 0; i < 12; i++) { try { fs.rmSync(inst.dir, { recursive: true, force: true }); return; } catch { waitSync(300); } }
}
const stopAll = () => { for (const i of instances) { try { stopInstance(i); } catch { /* 一台的清理失败不该拖垮其余 */ } } };
process.on('exit', stopAll);

/** 桩被调用的记录：一次调用一行 CALL，收到的参数原样记下来（"没被调用"这件事只能这么证明） */
const stubCalls = inst => (inst.flag && fs.existsSync(inst.flag))
  ? fs.readFileSync(inst.flag, 'utf8').split(/\r?\n/).filter(l => l.startsWith('CALL ')) : [];
const setMode = (inst, mode) => { if (inst.modeFile) fs.writeFileSync(inst.modeFile, mode); };
const stubCmd = `"${process.execPath}" "${STUB}"`;

/* ---------------- 夹具与上传小工具 ---------------- */
const pdfBytes = (label, padBytes = 0) => {
  const head = Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\ntrailer<</Root 1 0 R %% ${label}>>\n%%EOF\n`, 'latin1');
  return padBytes > 0 ? Buffer.concat([head, Buffer.alloc(padBytes, 0x20), Buffer.from('\n%%EOF\n', 'latin1')]) : head;
};
const DOCX_BYTES = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)]);   // 空 zip：签名校验认它是 docx

const mkProject = (inst, seq, name) => inst.admin.json('/api/projects', { method: 'POST', body: {
  batch_id: inst.batchId, title: `线性化验收评审对象${seq}`, recommend_seq: seq, category_code: '05',
  recommend_unit: '某某大学线性化验收学院', first_member_name: name, members_text: name, practice_years: 5 } })
  .then(r => r.data?.id || null);
const mkMaterial = (inst, projectId, kind, name) => inst.admin.json('/api/materials', { method: 'POST', body: {
  project_id: projectId, kind, name } }).then(r => r.data?.material?.id || null);
async function upload(inst, materialId, buf, fileName, extra = {}) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: /\.pdf$/i.test(fileName) ? 'application/pdf' : 'application/octet-stream' }), fileName);
  fd.append('change_type', extra.change_type || 'supplement');
  fd.append('note', extra.note || `线性化回归 ${TAG}`);
  return inst.admin.json(`/api/materials/${materialId}/versions`, { method: 'POST', body: fd });
}
async function attachPreviewFile(inst, versionId, buf, fileName) {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/pdf' }), fileName);
  return inst.admin.json(`/api/materials/versions/${versionId}/preview-file`, { method: 'POST', body: fd });
}
const storedFile = (inst, key) => fs.readFileSync(path.join(inst.storageDir, ...String(key).split('/')));

/**
 * 落盘一致性四连（三条入口共用）：库里的 sha256 与 size_bytes 必须对得上盘上那份字节，
 * storage_key 的摘要段必须由**最终字节**的哈希推出。
 * 这一条断言的不只是"线性化对不对"，而是备份清单的文件校验会不会集体误报：清单逐条比的就是
 * sha256 vs 实际文件哈希——写进去的是线性化前的号、盘上却是线性化后的文件，每一份材料都会被判成
 * "仓内文件被篡改"。
 */
function checkStored(inst, versionId, { expectLinearized, original, why = '' }) {
  const row = dbRow(inst.dbFile, 'SELECT * FROM material_version WHERE id = ?', versionId);
  if (!row) { ok(`${why}取到版本行`, false, `version=${versionId}`); return null; }
  const disk = storedFile(inst, row.storage_key);
  const sha = shaHex(disk);
  const marked = disk.subarray(0, 2048).toString('latin1').includes('/Linearized');
  ok(`${why}库里 sha256 = 落盘字节的实际哈希`, row.sha256 === sha, `库 ${String(row.sha256).slice(0, 12)}｜盘 ${sha.slice(0, 12)}`);
  ok(`${why}size_bytes = 落盘字节数`, Number(row.size_bytes) === disk.length, `库 ${row.size_bytes}｜盘 ${disk.length}B`);
  ok(`${why}storage_key 的摘要段由最终落盘内容推出（与 buildKey 同一口径）`,
    String(row.storage_key).endsWith(`-${sha}.pdf`) && String(row.storage_key).startsWith(`${inst.batchId}/${row.project_id}/`),
    row.storage_key);
  ok(`${why}落盘那份仍过 signatureProblem`, signatureProblem('pdf', disk) === null, signatureProblem('pdf', disk) || '放行');
  if (expectLinearized) {
    ok(`${why}落盘内容含 /Linearized 标记（首屏那条路真的走成了）`, marked, marked ? '头部 2KB 内有标记' : '头部 2KB 内没有标记');
    ok(`${why}落盘字节与原文件不同（确实重排过，不是把原样当成功）`, sha !== shaHex(original),
      `原 ${shaHex(original).slice(0, 12)}｜盘 ${sha.slice(0, 12)}`);
  } else {
    ok(`${why}落盘字节与原文件逐字节一致（兜底路径没改坏材料）`, Buffer.compare(disk, original) === 0,
      `原 ${original.length}B｜盘 ${disk.length}B`);
    ok(`${why}落盘内容不含 /Linearized（兜底路径不该假装做过）`, !marked, marked ? '竟然有标记' : '无标记');
  }
  return { row, disk, sha };
}

/** 留痕里能不能问出"这一份做没做、没做是因为什么"（审计是异步合批落库的，先等一下） */
async function auditDetail(inst, action, objectId) {
  await sleep(600);
  const r = await inst.admin.json(`/api/audit?action=${encodeURIComponent(action)}&object_id=${objectId}&size=5`);
  return (r.data?.logs || []).map(l => l.detail)
    .filter(d => d && (d.linearized !== undefined || d.linearize_skipped !== undefined))[0] || null;
}

/* =====================================================================
 * 1. 默认值只有一份出处：从代码里读，不在测试里抄数字
 * ===================================================================== */
section('1. 配置出处（真读一次 server/config.mjs，测试里不抄默认值）');
{
  const modUrl = JSON.stringify(pathToFileURL(path.join(ROOT, 'server/config.mjs')).href);
  const probe = (env, expr) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import config from ${modUrl};console.log(JSON.stringify(${expr}))`],
    { cwd: ROOT, env: { ...cleanEnv(process.env), NODE_ENV: 'local', ...env }, encoding: 'utf8', timeout: 30000 });
    try { return JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { return null; }
  };
  const dft = probe({}, 'config.pdfLinearize');
  ok('pdfLinearize 四个键都在（enabled / cmd / maxMb / timeoutMs）',
    !!dft && ['enabled', 'cmd', 'maxMb', 'timeoutMs'].every(k => k in dft), JSON.stringify(dft));
  ok('默认值：开、qpdf、80MB、60000ms', !!dft && dft.enabled === true && dft.cmd === 'qpdf' && dft.maxMb === 80 && dft.timeoutMs === 60000, JSON.stringify(dft));
  ok('PDF_LINEARIZE= 留空不被当成关（本项目"默认为真的开关不许被空值静默关掉"那条纪律）',
    probe({ PDF_LINEARIZE: '' }, 'config.pdfLinearize.enabled') === true, String(probe({ PDF_LINEARIZE: '' }, 'config.pdfLinearize.enabled')));
  ok('PDF_LINEARIZE=off 认得下来', probe({ PDF_LINEARIZE: 'off' }, 'config.pdfLinearize.enabled') === false, '');
  const ov = probe({ PDF_LINEARIZE_CMD: 'gs', PDF_LINEARIZE_MAX_MB: '12', PDF_LINEARIZE_TIMEOUT_MS: '5000' }, 'config.pdfLinearize');
  ok('三个值都能被环境覆盖（部署方换工具、调上限不必改代码）', ov?.cmd === 'gs' && ov?.maxMb === 12 && ov?.timeoutMs === 5000, JSON.stringify(ov));
  const zero = probe({ PDF_LINEARIZE_MAX_MB: '0' }, 'config.pdfLinearize.maxMb');
  const tiny = probe({ PDF_LINEARIZE_TIMEOUT_MS: '10' }, 'config.pdfLinearize.timeoutMs');
  ok('maxMb=0 是有效值（一份都不做）；timeoutMs 低于下限被钳到 1000（几十毫秒等于每次都杀进程，那是静默失效）',
    zero === 0 && tiny === 1000, `maxMb=${zero} timeoutMs=${tiny}`);
  ok('填了非数字回默认而不是回 0（回 0 等于把功能关了还显示成功）', probe({ PDF_LINEARIZE_MAX_MB: 'abc' }, 'config.pdfLinearize.maxMb') === 80, '');
  /* .env.example 是部署方唯一能查到的地方（架构体检 D 项锁的就是这条），这里再对一次本功能四个键 */
  const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  ok('四个变量在 .env.example 里都有条目与说明（配置不外漏）',
    ['PDF_LINEARIZE', 'PDF_LINEARIZE_CMD', 'PDF_LINEARIZE_MAX_MB', 'PDF_LINEARIZE_TIMEOUT_MS'].every(k => new RegExp(`^${k}=`, 'm').test(example)), '');
}

/* =====================================================================
 * 2. 兜底真打：本机没有 qpdf
 * ===================================================================== */
section('2. 命令不存在（本机真没装 qpdf）：上传必须成功，且落盘字节与原文件一致');
{
  const inst = await startInstance('missing');                 // 四个开关一律默认值 = "配了 qpdf 但机器上没装"
  const pid = await mkProject(inst, 1, '张三');
  const mid = await mkMaterial(inst, pid, 'annex', '回归-未装qpdf附件');
  const raw = pdfBytes('missing-qpdf', 4 * KB);
  const up = await upload(inst, mid, raw, '未装qpdf也要传得上.pdf', { change_type: 'initial' });
  ok('未装 qpdf 时上传仍然成功（绝不阻断、绝不 500）', up.status === 200 && !!up.data?.version_id, `${up.status} ${up.data?.message || ''}`);
  ok('响应里说得出"没做"以及为什么没做', up.data?.linearized === false && up.data?.linearize_skipped === 'command-not-found',
    `linearized=${up.data?.linearized} skipped=${up.data?.linearize_skipped}`);
  checkStored(inst, up.data?.version_id, { expectLinearized: false, original: raw, why: '未装 qpdf｜' });
  const det = await auditDetail(inst, 'material.upload_version', mid);
  ok('留痕 detail 里同样留得下这句原因（值班在日志页能问出来这台装没装 qpdf）',
    det?.linearized === false && det?.linearize_skipped === 'command-not-found', JSON.stringify(det));
  stopInstance(inst);
}

/* =====================================================================
 * 3. 成功路径：桩命令真打（单份上传入口 + 幂等与恢复历史版本）
 * ===================================================================== */
section('3. 单份上传（addVersion）：桩命令真跑，sha256 与 storage_key 都跟着最终字节走');
{
  const flag = path.join(TMP, `calls-stub-${TAG}.log`);
  const inst = await startInstance('stub', { PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: flag });
  const pid = await mkProject(inst, 11, '李四');
  const mid = await mkMaterial(inst, pid, 'application', '教学成果奖申报书');
  const raw = pdfBytes('stub-ok', 4096);
  const up = await upload(inst, mid, raw, '申报书-扫描件.pdf', { change_type: 'initial' });
  ok('桩命令在链上真跑到了（上传成功且线性化标志为真）',
    up.status === 200 && up.data?.linearized === true, `${up.status} linearized=${up.data?.linearized} skipped=${up.data?.linearize_skipped}`);
  const v1 = checkStored(inst, up.data?.version_id, { expectLinearized: true, original: raw, why: '单份上传｜' });
  const calls1 = stubCalls(inst);
  ok('外部命令恰好被调用一次', calls1.length === 1, `${calls1.length} 次`);
  let argv = [];
  try { argv = JSON.parse(calls1[0]?.split(' argv=')[1] || '[]'); } catch { /* 桩没记下参数 */ }
  ok('调用约定就是 qpdf 那一条：`--linearize 输入 输出`', argv[0] === '--linearize' && argv.length === 3, JSON.stringify(argv));
  /* 临时件落哪儿不是小事：仓库根目录有 node --watch 在跑，落进仓库就是一次重启风暴。
     跑完再看时文件早已被 finally 删掉，所以判路径字符串而不是判存在性。 */
  const norm = p => path.normalize(String(p)).replace(/\\/g, '/').toLowerCase();
  ok('临时输入件写在 os.tmpdir() 下（不在仓库里）',
    !!argv[1] && norm(argv[1]).startsWith(norm(os.tmpdir())), argv[1] || '桩没收到路径');
  ok('临时件前缀带进程号与时刻（同机多实例并发上传不撞名）', /^grs-lin-\d+-\d+-[a-z0-9]+-in\.pdf$/i.test(path.basename(String(argv[1] || ''))),
    path.basename(String(argv[1] || '')));

  /* 幂等（一）：同一份原始字节再传一次。桩是确定性函数 → 两版内容逐字节相同 → sha256 相同。
     （键里带版本号，所以 v1/v2 是两个对象名，这是材料版本链原有的口径，本轮不改；
     这里要锁的是"同一份输入线性化两次不会漂出一个新哈希"——哈希一漂，备份清单与去重对账就全乱。） */
  const up2 = await upload(inst, mid, pdfBytes('stub-ok', 4096), '同一份内容再传一次.pdf');
  const v2 = checkStored(inst, up2.data?.version_id, { expectLinearized: true, original: pdfBytes('stub-ok', 4096), why: '同内容重传｜' });
  ok('同一份内容重复线性化结果稳定：两版 sha256 相同', v1?.sha === v2?.sha, `${String(v1?.sha).slice(0, 12)} vs ${String(v2?.sha).slice(0, 12)}`);
  ok('稳定到落盘字节逐字节相同（不是"标记位置随机漂"那种假稳定）', Buffer.compare(v1.disk, v2.disk) === 0,
      `v1 ${v1.disk.length}B / v2 ${v2.disk.length}B`);
  ok('两版的 storage_key 只差版本号、摘要段一致（键仍由同一份哈希推出，寻址口径没漂）',
    /-v1-([0-9a-f]{64})\.pdf$/.test(v1.row.storage_key) && v1.row.storage_key.replace('-v1-', '-v2-') === v2.row.storage_key,
    `${v1.row.storage_key} → ${v2.row.storage_key}`);

  /* 幂等（二）：恢复历史版本走的就是"把旧对象字节重新喂给 addVersion"这条路，
     它不该再起一次外部进程，也不该产生新字节。 */
  const beforeRevert = stubCalls(inst).length;
  const rv = await inst.admin.json(`/api/materials/${mid}/revert`, { method: 'POST', body: { ver_no: 1, change_type: 'supplement', note: '恢复到 v1' } });
  ok('恢复历史版本仍然成功（走的就是 addVersion，所以这条也必须安全）', rv.status === 200 && !!rv.data?.version_id,
    `${rv.status} ${rv.data?.message || ''}`);
  ok('恢复路径认出"已经线性化过"，不重复处理', rv.data?.linearized === false && rv.data?.linearize_skipped === 'already-linearized',
    `linearized=${rv.data?.linearized} skipped=${rv.data?.linearize_skipped}`);
  const rvRow = dbRow(inst.dbFile, 'SELECT * FROM material_version WHERE id = ?', rv.data?.version_id);
  ok('恢复不产生新字节：新版 sha256 与被恢复那一版相同', rvRow?.sha256 === v1?.sha,
    `${String(rvRow?.sha256).slice(0, 12)} vs ${String(v1?.sha).slice(0, 12)}`);
  ok('恢复这一路没有再调用外部命令', stubCalls(inst).length === beforeRevert, `恢复前 ${beforeRevert} 次 → 现在 ${stubCalls(inst).length} 次`);
  stopInstance(inst);
}

/* =====================================================================
 * 4. 同名覆盖入口（replaceCurrentVersion，由材料包导入驱动）
 * ===================================================================== */
section('4. 同名覆盖（replaceCurrentVersion）：批量导入换文件时同样线性化，且不追加版本');
{
  const flag = path.join(TMP, `calls-replace-${TAG}.log`);
  const inst = await startInstance('repl', { PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: flag });
  const UNIT = '某某大学线性化验收学院';
  const pidA = await mkProject(inst, 21, '王五');
  const pidB = await mkProject(inst, 22, '赵六');
  ok('两项验收评审对象建好（材料包按「推荐单位-第一完成人」挂接）', !!pidA && !!pidB, `${pidA} / ${pidB}`);

  const pack = appLabel => zip([
    { name: `${UNIT}-王五/${UNIT}-王五-申报书.pdf`, data: pdfBytes(appLabel) },
    { name: `${UNIT}-王五/${UNIT}-王五-附件.pdf`, data: pdfBytes('annex-stable') },
    { name: `${UNIT}-赵六/${UNIT}-赵六-申报书.pdf`, data: pdfBytes('zhao-app') },
    { name: `${UNIT}-赵六/${UNIT}-赵六-附件.pdf`, data: pdfBytes('zhao-annex') },
  ]);
  const zipForm = (buf, extra = {}) => {
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'application/zip' }), `lin-${TAG}.zip`);
    fd.append('batch_id', inst.batchId);
    for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
    return fd;
  };

  const first = await inst.admin.json('/api/projects/import-materials/commit', { method: 'POST', body: zipForm(pack('app-first')) });
  ok('首次材料包导入成功（评审未开始，四份材料走 initial 挂到 addVersion）',
    first.status === 200 && Number(first.data?.stats?.versions_added) === 4,
    `${first.status} versions_added=${first.data?.stats?.versions_added} attached=${first.data?.attached}`);
  ok('批量导入这条链也真调用了外部命令（四份 PDF 各一次）', stubCalls(inst).length === 4, `${stubCalls(inst).length} 次`);

  const appMat = dbRow(inst.dbFile, "SELECT id FROM material WHERE project_id = ? AND kind = 'application'", pidA);
  const before = dbRow(inst.dbFile, 'SELECT * FROM material_version WHERE material_id = ? AND is_current = 1', appMat?.id);
  checkStored(inst, before?.id, { expectLinearized: true, original: pdfBytes('app-first'), why: '导入首轮｜' });

  /* 换掉主材料（内容不同）：评审未开始 → 判定 replace → 就地替换当前版、不追加版本。
     下面第二条锁的是本轮发现的一个**副作用**：导入的"内容一致就跳过"判据比的是包内原始字节的 sha256，
     而库里存的号是线性化之后的——于是"与当前版一字未改"的文件也会被判 replace 走一遍覆盖
     （覆盖结果仍是同样的字节与键，数据不变，但预览里要点确认、留痕会写"已覆盖"）。
     这条判据在 package-import.mjs 里，不在本轮允许改动的文件范围内，改不了；锁在这里是让它别悄悄发生。 */
  const pv = await inst.admin.json('/api/projects/import-materials/preview', { method: 'POST', body: zipForm(pack('app-second-内容已换')) });
  const rowA = (pv.data?.rows || []).find(r => r.project_id === pidA) || {};
  const slotApp = (rowA.materials || []).find(m => m.kind === 'application');
  const slotAnnex = (rowA.materials || []).find(m => m.kind === 'annex');
  ok('预览把内容变了的同名文件判为 replace', pv.status === 200 && slotApp?.action === 'replace',
    JSON.stringify({ status: pv.status, action: slotApp?.action }));
  ok('已知副作用：内容一字未改的附件也被判成 replace（原字节 sha 与线性化后的号对不上）',
    slotAnnex?.action === 'replace', `annex.action=${slotAnnex?.action}`);

  const callsBefore = stubCalls(inst).length;
  const commit = await inst.admin.json('/api/projects/import-materials/commit', { method: 'POST', body: zipForm(pack('app-second-内容已换'), { file_overwrite: 'all' }) });
  ok('同名覆盖执行成功', commit.status === 200, `${commit.status} ${(commit.data?.message || '').slice(0, 40)}`);
  const after = dbRow(inst.dbFile, 'SELECT * FROM material_version WHERE material_id = ? AND is_current = 1', appMat?.id);
  ok('覆盖不追加版本（仍是同一条版本行）',
    after?.id === before?.id && Number(dbRow(inst.dbFile, 'SELECT COUNT(*) c FROM material_version WHERE material_id = ?', appMat.id)?.c) === 1,
    `版本数 ${dbRow(inst.dbFile, 'SELECT COUNT(*) c FROM material_version WHERE material_id = ?', appMat.id)?.c}`);
  ok('覆盖入口真的调用了外部命令（这次导入的四份材料各一次）', stubCalls(inst).length === callsBefore + 4, `${callsBefore} → ${stubCalls(inst).length}`);
  checkStored(inst, after?.id, { expectLinearized: true, original: pdfBytes('app-second-内容已换'), why: '同名覆盖｜' });
  const rep = (commit.data?.replaced_detail || []).find(x => x.material_id === appMat?.id) || {};
  ok('覆盖结果逐份说清了换掉的是哪一份（before 是旧指纹、after 是线性化后的新指纹）',
    rep?.after?.sha256 === after?.sha256 && rep?.before?.sha256 === before?.sha256 && after?.sha256 !== before?.sha256,
    `before=${String(rep?.before?.sha256).slice(0, 8)} after=${String(rep?.after?.sha256).slice(0, 8)}`);
  stopInstance(inst);
}

/* =====================================================================
 * 5. Word 的 PDF 伴生件入口（attachPreview）
 * ===================================================================== */
section('5. 伴生 PDF（attachPreview）：专家真正内联渲染的那份字节也得线性化');
{
  const flag = path.join(TMP, `calls-prev-${TAG}.log`);
  const inst = await startInstance('prev', { PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: flag });
  const pid = await mkProject(inst, 31, '孙七');
  const mid = await mkMaterial(inst, pid, 'annex', '回归-Word材料');
  const doc = await upload(inst, mid, DOCX_BYTES, '回归夹具-Word.docx');
  ok('Word 版本先传上去（docx 不进线性化那条路，也不该起外部进程）',
    doc.status === 200 && doc.data?.linearized === false && doc.data?.linearize_skipped === 'not-pdf',
    `${doc.status} skipped=${doc.data?.linearize_skipped}`);
  ok('非 PDF 一份也不调用外部命令', stubCalls(inst).length === 0, `${stubCalls(inst).length} 次`);

  const rawPdf = pdfBytes('preview-companion', 2 * KB);
  const at = await attachPreviewFile(inst, doc.data?.version_id, rawPdf, '伴生预览.pdf');
  ok('伴生 PDF 挂接成功且做了线性化', at.status === 200 && at.data?.linearized === true,
    `${at.status} linearized=${at.data?.linearized} skipped=${at.data?.linearize_skipped}`);
  const row = dbRow(inst.dbFile, 'SELECT * FROM material_version WHERE id = ?', doc.data?.version_id);
  const disk = storedFile(inst, row.preview_key);
  ok('伴生件落盘内容含 /Linearized（Word 材料的首屏同样要快）',
    disk.subarray(0, 2048).toString('latin1').includes('/Linearized'), row.preview_key);
  ok('preview_key 的摘要段由伴生件最终字节推出', String(row.preview_key).endsWith(`-${shaHex(disk)}.pdf`), row.preview_key);
  ok('伴生件仍过 signatureProblem（取流时按 PDF 内联送出去）', signatureProblem('pdf', disk) === null, signatureProblem('pdf', disk) || '放行');
  ok('挂伴生件时外部命令被调用一次', stubCalls(inst).length === 1, `${stubCalls(inst).length} 次`);
  stopInstance(inst);
}

/* =====================================================================
 * 6-8. 兜底路径：开关关 / 体积超上限 / 命令跑坏的四种形态
 * ===================================================================== */
section('6. 开关 PDF_LINEARIZE=off：一份也不调用外部命令');
{
  const flag = path.join(TMP, `calls-off-${TAG}.log`);
  const inst = await startInstance('off', { PDF_LINEARIZE: 'off', PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: flag });
  const pid = await mkProject(inst, 41, '周八');
  const mid = await mkMaterial(inst, pid, 'annex', '回归-开关关附件');
  const raw = pdfBytes('switch-off', 2 * KB);
  const up = await upload(inst, mid, raw, '开关关也要传得上.pdf');
  ok('开关关时上传成功', up.status === 200, `${up.status}`);
  ok('响应写明 skipped=off', up.data?.linearized === false && up.data?.linearize_skipped === 'off', String(up.data?.linearize_skipped));
  ok('开关关时外部命令一次也没被调用（桩的标志文件一个字节都没被写）',
    !fs.existsSync(flag) && stubCalls(inst).length === 0, `标志文件存在=${fs.existsSync(flag)}`);
  checkStored(inst, up.data?.version_id, { expectLinearized: false, original: raw, why: '开关关｜' });
  stopInstance(inst);
}

section('7. 体积超 PDF_LINEARIZE_MAX_MB：不做，也不起进程');
{
  const flag = path.join(TMP, `calls-big-${TAG}.log`);
  const inst = await startInstance('big', { PDF_LINEARIZE_MAX_MB: '1', PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: flag });
  const pid = await mkProject(inst, 51, '吴九');
  const mid = await mkMaterial(inst, pid, 'annex', '回归-超大附件');
  const big = pdfBytes('over-cap', 2 * MB);                  // 2MB：超过本实例的 1MB 上限，但远低于届次参数里的 300MB
  const up = await upload(inst, mid, big, '超过上限的扫描件.pdf', { change_type: 'initial' });
  ok('超过上限的材料照样上传成功（上限说的是"别做"，不是"别传"）', up.status === 200, `${up.status} ${up.data?.message || ''}`);
  ok('响应写明 skipped=over-<上限>mb（数字来自配置而不是写死 80）',
    up.data?.linearized === false && /^over-\d+mb$/.test(String(up.data?.linearize_skipped || '')), String(up.data?.linearize_skipped));
  ok('超上限时外部命令一次也没被调用（大文件不该在导入路径上白白多一次全量读写）',
    !fs.existsSync(flag) && stubCalls(inst).length === 0, `标志文件存在=${fs.existsSync(flag)}`);
  checkStored(inst, up.data?.version_id, { expectLinearized: false, original: big, why: '超上限｜' });
  const pid2 = await mkProject(inst, 52, '吴十');
  const mid2 = await mkMaterial(inst, pid2, 'annex', '回归-上限内附件');
  const up2 = await upload(inst, mid2, pdfBytes('under-cap', 512 * KB), '上限内的扫描件.pdf');
  ok('同一实例上限之下的文件照旧做（证明上一条真的是体积闸，而不是别的原因）',
    up2.status === 200 && up2.data?.linearized === true && stubCalls(inst).length === 1,
    `linearized=${up2.data?.linearized} 调用 ${stubCalls(inst).length} 次`);
  stopInstance(inst);
}

section('8. 命令跑坏的形态：一律退回原字节，上传仍 200');
{
  const flag = path.join(TMP, `calls-broken-${TAG}.log`);
  const modeFile = path.join(TMP, `mode-broken-${TAG}.txt`);
  fs.writeFileSync(modeFile, 'fail');
  /* 超时阈值这里给默认值而不是 1 秒：Windows 上第一次 spawn 一个新脚本的进程要 1 秒上下
     （杀软首扫），阈值压到 1 秒会把"非零退出"这一类误判成 timeout，四条兜底就分不清各自动了什么。
     超时那条单独一台实例、单独一个模式跑，判据才干净。 */
  const inst = await startInstance('broken', { PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: flag, TAAR_STUB_MODE_FILE: modeFile });
  const cases = [
    ['fail', '退出码非零', 'exit-7'],
    ['empty', '输出为空', 'empty-output'],
    ['garbage', '输出不以 %PDF- 开头', 'bad-output'],
  ];
  const names = ['郑十', '钱二', '孙三', '李四'];
  for (const [index, [mode, label, expectSkipped]] of cases.entries()) {
    setMode(inst, mode);
    const casePid = await mkProject(inst, 61 + index, names[index]);
    const mid = await mkMaterial(inst, casePid, 'annex', `回归-桩坏-${mode}`);
    const raw = pdfBytes(`broken-${mode}`, KB);
    const up = await upload(inst, mid, raw, `桩-${mode}.pdf`);
    ok(`${label}：上传仍 200 且不报错`, up.status === 200, `${up.status} ${up.data?.message || ''}`);
    ok(`${label}：skipped=${expectSkipped}`, up.data?.linearized === false && up.data?.linearize_skipped === expectSkipped,
      `skipped=${up.data?.linearize_skipped}`);
    checkStored(inst, up.data?.version_id, { expectLinearized: false, original: raw, why: `${mode}｜` });
  }
  setMode(inst, 'ok');                                        // 同一台实例把桩修好：证明前面三条红都红在桩而不在产品
  const okPid = await mkProject(inst, 64, '周五');
  const midOk = await mkMaterial(inst, okPid, 'annex', '回归-修好之后');
  const upOk = await upload(inst, midOk, pdfBytes('broken-then-ok', KB), '修好后能做成的.pdf');
  ok('把桩修好后同一台实例立刻能做成（前面三条确实是桩的行为造成的）',
    upOk.status === 200 && upOk.data?.linearized === true, `${upOk.status} skipped=${upOk.data?.linearize_skipped}`);
  stopInstance(inst);

  /* 超时单独一台：阈值 1 秒、桩占 4 秒。既验"超时就退回原字节"，也验超时闸真的会掐进程
     ——等满 4 秒才返回就等于 timeout 参数没传下去，那样一份烂 PDF 能把整批导入按住。 */
  const inst2 = await startInstance('tmo', { PDF_LINEARIZE_CMD: stubCmd, TAAR_STUB_FLAG: path.join(TMP, `calls-tmo-${TAG}.log`), TAAR_STUB_MODE: 'slow', PDF_LINEARIZE_TIMEOUT_MS: '1000' });
  const pid2 = await mkProject(inst2, 62, '钱一');
  const mid2 = await mkMaterial(inst2, pid2, 'annex', '回归-超时附件');
  const raw2 = pdfBytes('timeout-case', KB);
  const t0 = Date.now();
  const upT = await upload(inst2, mid2, raw2, '超时的扫描件.pdf');
  const ms = Date.now() - t0;
  ok('超时：上传仍 200 且不报错', upT.status === 200, `${upT.status} ${upT.data?.message || ''}｜耗时 ${ms}ms`);
  ok('超时：skipped=timeout 且落盘是原字节', upT.data?.linearized === false && upT.data?.linearize_skipped === 'timeout',
    `skipped=${upT.data?.linearize_skipped}｜耗时 ${ms}ms`);
  checkStored(inst2, upT.data?.version_id, { expectLinearized: false, original: raw2, why: '超时｜' });
  ok('超时是被 timeout 掐断的，不是等桩跑完（超时闸真的有效）', ms < 3500, `实测 ${ms}ms（超时配 1000ms，桩本身占 4000ms）`);
  stopInstance(inst2);
}

/* =====================================================================
 * 9. 卫生：临时件不许落进仓库、也不许留在临时目录里
 * ===================================================================== */
section('9. 临时件卫生');
{
  const stray = fs.readdirSync(ROOT).filter(n => /^grs-lin(-|$)/.test(n));
  ok('仓库根目录没有留下任何 grs-lin-* 文件（node --watch 在跑，落进来就是重启风暴）', stray.length === 0, stray.join(', ') || '零个');
  const inData = ['data', 'storage', 'logs'].flatMap(d => {
    try { return fs.readdirSync(path.join(ROOT, d)).filter(n => /^grs-lin/.test(n)).map(n => `${d}/${n}`); } catch { return []; }
  });
  ok('data/ storage/ logs/ 里也没有', inData.length === 0, inData.join(', ') || '零个');
  /* 被测方 finally 里的清理要真清掉：只写不删等于把临时盘当仓库用 */
  await sleep(600);
  const left = fs.readdirSync(os.tmpdir()).filter(n => /^grs-lin-\d+-/.test(n));
  ok('os.tmpdir() 里的线性化临时件跑完已被清掉（finally 真的执行了）', left.length === 0, left.slice(0, 3).join(', ') || '零个残留');
}

console.log(`\nPDF 线性化入库链验收：${pass} 通过 / ${fail} 失败`);
stopAll();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用；实例目录各自已清过 */ }
process.exit(fail ? 1 : 0);
