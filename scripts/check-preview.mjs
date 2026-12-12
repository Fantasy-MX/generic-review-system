/**
 * 材料预览链路验收：管理员与专家都能拿到「可直接打开」的预览地址，且票据可用。
 * 用法：node scripts/check-preview.mjs
 */
import { DatabaseSync } from 'node:sqlite';
import { ADMIN_PW } from './acceptance-cred.mjs';
import { warnIfDemoDbWritable, isDemoDb } from './common.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import vm from 'node:vm';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fixZeroAreaCropBox } from '../server/lib/pdf-box.mjs';

const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;
let pass = 0, fail = 0;
const ok = (n, c, i = '') => { c ? (pass++, console.log(`  ✔ ${n}${i ? ' — ' + i : ''}`)) : (fail++, console.log(`  ✘ ${n}${i ? ' — ' + i : ''}`)); };
const head = t => console.log(`\n—— ${t} ——`);

function client() {
  const jar = new Map();
  return {
    async req(p, opt = {}) {
      const headers = { ...(opt.headers || {}) };
      if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await fetch(BASE + p, { ...opt, headers });
      for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
        const [kv] = s.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1));
      }
      return res;
    },
    async json(p, opt) { const r = await this.req(p, opt); return { status: r.status, data: await r.json().catch(() => null) }; },
    /* 给下面的 DOM 垫片用的：垫片里的 fetch 是另起的一次次请求，得能把这个会话带上 */
    cookieHeader() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; '); },
  };
}

/* 夹具库：必须指向副本（FIXTURE_DB=<副本路径> + PORT=<副本实例端口>）。
   本脚本会往库里造 Word 材料夹具，直接对着演示库跑就是污染演示数据（复审 N-02）。
   只有显式 --allow-demo 才允许打开演示库——那条路仅供只读排查，仍然会写夹具，慎用。 */
const dbPath = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
const isDemoTarget = !process.env.FIXTURE_DB;
if (isDemoTarget && !process.argv.includes('--allow-demo')) {
  console.error('拒绝执行：本脚本会往库里写 Word 材料夹具，不能对着演示库 data/review.db 跑。');
  console.error('请先 `node scripts/preflight.mjs --provision` 准备影子副本，再用它给出的 FIXTURE_DB / PORT 运行；');
  console.error('确实要在演示库上只读排查时，加 --allow-demo（不推荐，仍会写夹具）。');
  process.exit(2);
}
const raw = new DatabaseSync(dbPath, { readOnly: true });
const batch = raw.prepare('SELECT id FROM batch ORDER BY created_at LIMIT 1').get();
/* 取样必须确定：下面这一支会往库里造 Word 夹具（见"2. Word 材料夹具"），
   不带条件的 `LIMIT 1` 在 SQLite 里不保证顺序，重跑时可能正好取到那份 docx，
   而"原生 PDF"那几条断言的前提就是**当前版、能直接内联渲染的 PDF**。 */
const ver = raw.prepare(
  `SELECT v.id, v.material_id, m.project_id FROM material_version v
   JOIN material m ON m.id = v.material_id
   JOIN project p ON p.id = m.project_id
   WHERE p.batch_id = ? AND v.is_current = 1 AND v.ext = 'pdf' AND v.preview_key IS NULL
   ORDER BY v.created_at, v.id LIMIT 1`).get(batch.id);
/* 该评审对象的任一在任专家（用于验证专家侧链路），以及一个「未被分配」的专家（用于验证越权仍被拒） */
const assigned = raw.prepare(
  `SELECT t.expert_id FROM assign_task t WHERE t.project_id = ? AND t.active_key IS NOT NULL LIMIT 1`).get(ver.project_id);
const outsider = raw.prepare(
  `SELECT t2.expert_id FROM assign_task t2 WHERE t2.project_id <> ? AND t2.active_key IS NOT NULL
   AND t2.expert_id NOT IN (SELECT expert_id FROM assign_task WHERE project_id = ?) LIMIT 1`).get(ver.project_id, ver.project_id);
const loginOf = id => raw.prepare('SELECT login_name FROM account WHERE id = ?').get(id)?.login_name;
const assignedLogin = assigned ? loginOf(assigned.expert_id) : '';
const outsiderLogin = outsider ? loginOf(outsider.expert_id) : '';
/* Word 夹具的出处（下面第 2 段用）：同一份副本里已经造过就复用，别每跑一次就往版本链上叠一节 */
const fixtureVer = raw.prepare(
  `SELECT id FROM material_version WHERE file_name = '回归夹具-Word材料.docx' AND ext = 'docx'
   ORDER BY created_at DESC, id DESC LIMIT 1`).get()?.id || null;
raw.close();

const admin = client();
await admin.json('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ login_name: 'admin', password: ADMIN_PW }) });
/* 演示专家口令已按人随机生成：按登录号从管理员「查看密码」通道取回本人那份 */
const credOf = async login => {
  if (!login) return '';
  const list = await admin.json(`/api/experts?kw=${encodeURIComponent(login)}&size=50`);
  const row = (list.data?.experts || []).find(x => x.login_name === login);
  return row ? (await admin.json(`/api/experts/${row.id}/credential`)).data?.credential?.password || '' : '';
};
const assignedPw = await credOf(assignedLogin);
const outsiderPw = await credOf(outsiderLogin);
const at = await admin.json(`/api/materials/versions/${ver.id}/preview-token`);
ok('管理员可申请预览票据', at.status === 200 && !!at.data?.token, `${at.status} ${at.data?.message || ''}`);
ok('preview_url 自带版本号 v（修复管理员点开报「预览链接不完整」）',
  /v=[0-9a-f]{32}/.test(at.data?.preview_url || '') && /t=/.test(at.data?.preview_url || ''), at.data?.preview_url);
/* 水印文字**不进 URL**（交叉检查 O2）：地址会留在浏览器历史与代理日志里，而且谁都能改写，
   拿它当水印等于让查看人自己签名。姓名与账号由 preview-token 接口按票据当场返回。 */
ok('preview_url 不带水印参数（姓名与账号不进 URL）',
  !/wm=/.test(at.data?.preview_url || ''), at.data?.preview_url);
ok('水印改由票据接口返回，且带的是查看人的姓名与账号',
  /·/.test(String(at.data?.watermark || '')) && String(at.data?.watermark).length > 3, at.data?.watermark);
ok('票据有效期 ≥2 小时', Number(at.data?.expires_in) >= 7200, `${at.data?.expires_in}s`);
const page = await admin.req(at.data.preview_url);
ok('preview.html 可直接打开', page.status === 200, String(page.status));
const stream = await admin.req(at.data.file_url);
ok('管理员可取到材料流', stream.status === 200 && Number(stream.headers.get('content-length')) > 0,
  `${stream.status} ${stream.headers.get('content-type')} ${stream.headers.get('content-length')}B`);
ok('响应为 inline 且禁缓存（不可下载）',
  /^inline/i.test(stream.headers.get('content-disposition') || '') && /no-store/i.test(stream.headers.get('cache-control') || ''),
  (stream.headers.get('content-disposition') || '').slice(0, 28));

if (assigned) {
  const ex = client();
  await ex.json('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login_name: assignedLogin, password: assignedPw }) });
  const et = await ex.json(`/api/materials/versions/${ver.id}/preview-token`);
  ok('被分配专家可预览', et.status === 200 && /v=/.test(et.data?.preview_url || ''), `${et.status}`);
  ok('专家票据同样 ≥2 小时', Number(et.data?.expires_in) >= 7200, `${et.data?.expires_in}s`);
  /* 票据绑会话（2026-11-07 五视角审阅·安全）：预览票是 bearer，会进 URL、浏览器历史与代理日志。
     带会话取流时服务端把票面账号与当前登录账号对不上就当场 403，"捡到别人的一条链接"不等于看完原件。
     正反两条一起写：只锁 403 那一半，实现就会退化成"带会话一律不许取流"而没人发现。 */
  const ownStream = await ex.req(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(et.data.token || '')}`);
  ok('本人票据 + 本人会话取流 → 200（绑会话没把正常预览这条路一起关掉）',
    ownStream.status === 200 && Number(ownStream.headers.get('content-length')) > 0,
    `${ownStream.status} ${ownStream.headers.get('content-length')}B`);
  const crossRes = await ex.req(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(at.data.token || '')}`);
  const crossBody = await crossRes.json().catch(() => ({}));
  ok('管理员开的票配专家会话 → 403，且说的是"与当前登录账号不一致"',
    crossRes.status === 403 && /登录账号不一致/.test(String(crossBody?.message || '')),
    `${crossRes.status} ${String(crossBody?.message || '').slice(0, 40)}`);
  /* 取流留痕是这条防泄露形态的另一半（水印在纸上、留痕在日志里）：开票一条、整份取流一条。
     留痕是合批异步落库的，所以这里带一轮最多 3 秒的等待，而不是"读不到就算它没写"。 */
  {
    const want = ['material.preview_open', 'material.stream_full'];
    let audRows = new Set();
    for (let i = 0; i < 15 && !want.every(a => audRows.has(a)); i++) {
      await new Promise(r => setTimeout(r, 200));
      const ar = new DatabaseSync(dbPath, { readOnly: true });
      try { audRows = new Set(ar.prepare('SELECT DISTINCT action FROM audit_log WHERE action IN (?, ?)').all(want[0], want[1]).map(x => x.action)); }
      finally { ar.close(); }
    }
    ok('开票与整份取流各留下一条审计（"这份材料被谁完整取走过"事后查得到）',
      want.every(a => audRows.has(a)), [...audRows].join(' | ') || '两条都没有');
  }
}
if (outsider) {
  const ou = client();
  await ou.json('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login_name: outsiderLogin, password: outsiderPw }) });
  const ot = await ou.json(`/api/materials/versions/${ver.id}/preview-token`);
  ok('未分配该评审对象的专家仍被拒（权限未因修复而放宽）', ot.status === 403, `${ot.status} ${ot.data?.message || ''}`);
}

/* =====================================================================
 * 追加一节：大文件预览的「带进度加载」改造（任务 #152 → 本条 #153）
 *
 * 风险面按大小排：
 *   ① 不可下载口径被放宽——本轮动了 iframe 地址的拼法，还新增一条 blob 渲染的路；
 *   ② 界面显示的总字节数与实际会发出去的字节数分家——Word 材料在线渲染的是**伴生 PDF**，
 *      与库里 size_bytes 不是一个数，进度条的分母只能取接口下发的那一个；
 *   ③ 进度压根没画出来（云端 4Mbps 下"黑屏 25 秒"就是改造前这条链的病灶）。
 * 做法上优先**行为断言**（真 HTTP 响应头、真字节流、真跑一遍前端模块），
 * 只有行为够不着的地方才留正则，并在每条正则旁写明为什么留。
 * ===================================================================== */
console.log('\n—— 预览加载改造：取数路线、进度遮罩与不可下载口径 ——');

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const MB = 1048576;
const TOOLBAR_OFF = '#toolbar=0';          // 关掉内置查看器工具栏＝关掉材料唯一的下载入口
const DOCX_BYTES = 22;                      // 下面夹具 docx 的字节数（空 zip：4 字节头 + 18 字节尾）
const jsSrc = fs.readFileSync(path.join(ROOT_DIR, 'web/js/preview.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT_DIR, 'web/preview.html'), 'utf8');

/** 真读一次服务端 config（子进程，与 check-robustness 同一做法）。
 *  为什么不在测试里写 60、也不去源码里抠数字：数值只该有一份出处，抄一遍就等于
 *  "改 config 的人测不出自己改了什么"。 */
const probeCfg = (env, expr) => {
  const modUrl = p => JSON.stringify(pathToFileURL(p).href);   // 模板串里的 ${} 只到第一个 } 为止，路径这层得单独包一下
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import config from ${modUrl(path.join(ROOT_DIR, 'server/config.mjs'))};console.log(JSON.stringify(${expr}))`],
  { cwd: ROOT_DIR, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
  try { return JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { return null; }
};

/* ---------------- 最小 DOM 垫片：把 web/js/preview.js 真的跑一遍 ----------------
   为什么要它：本轮要锁的是"PDF 的 iframe 地址到底带不带 #toolbar=0""百分比与已下载/速率
   有没有真的写进遮罩""blob 地址收起时有没有 revoke"——这些全发生在浏览器里，HTTP 断言看不见；
   换成正则去抠源码字符串，改个变量名就红、拼错字符串却照样绿，更判断不出"走的是哪条路"。
   preview.js 是零构建站点的模块（没有 import/export），可以当普通脚本在 vm 里执行，
   配一份只到"够用"的 DOM 就够：挂上去的 iframe src、遮罩上逐次写过的文案、blob 地址与 revoke
   调用都读得出来。垫片里的 fetch 打的是真实例——票据、file_url、字节流都是服务端真发出来的那份。 */
class VNode {
  constructor(tag) {
    this.nodeType = 1; this.tagName = String(tag || '').toUpperCase();
    this.childNodes = []; this.attrs = {}; this.style = {}; this._cls = ''; this._text = '';
    this._hist = []; this.handlers = {}; this.clientWidth = 1280; this.clientHeight = 720;
  }
  get className() { return this._cls; }
  set className(v) { this._cls = String(v == null ? '' : v); }
  get textContent() { return this._text + this.childNodes.map(c => c.textContent || '').join(''); }
  /* 记录每一次赋值：进度文案是一遍遍覆盖写的，只看最终值等于什么都没测
     （"99% 之后跳回 40%"这类缺陷只在过程里现形） */
  set textContent(v) { this.childNodes.length = 0; this._text = v == null ? '' : String(v); this._hist.push(this._text); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') this._cls = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : (k === 'class' ? this._cls : null); }
  append(...kids) { for (const k of kids.flat(9)) if (k !== null && k !== undefined && k !== false && k !== '') this.childNodes.push(k); }
  appendChild(n) { this.childNodes.push(n); return n; }
  replaceChildren(...kids) { this.childNodes.length = 0; this.append(...kids); }
  addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f); }
  removeEventListener() {}
  get classList() {
    const self = this, set = () => new Set(self._cls.split(/\s+/).filter(Boolean));
    return { add: c => { self._cls = [...set(), c].join(' '); }, remove: c => { self._cls = [...set()].filter(x => x !== c).join(' '); }, contains: c => set().has(c) };
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [], hit = n => sel.startsWith('.') ? n._cls.split(/\s+/).includes(sel.slice(1)) : n.tagName === sel.toUpperCase();
    const walk = n => { for (const c of n.childNodes) { if (c.nodeType === 1 && hit(c)) out.push(c); walk(c); } };
    walk(this); return out;
  }
  dispatch(type, ev = {}) { for (const f of (this.handlers[type] || [])) f({ type, preventDefault() {}, ...ev }); }
}

/** 跑一遍预览页。`transformToken` 只用来把**下发字段**换成"服务端在另一种配置下会发的那个值"
   （例如把 buffer_max_bytes 压到比材料还小），其余一律照接口原样。
   `noInlinePdf` 模拟"浏览器没有内置 PDF 查看组件"（360 极速版 X 这类），验证 pdf.js 兼容分支。 */
const runPreviewPage = async ({ baseUrl, cookie, previewUrl, transformToken, ready, timeoutMs = 30000, noInlinePdf = false, blankIframe = false, shellKernel = false }) => {
  const created = [], root = new VNode('div'), winH = {}, timers = [], revokes = [], blobs = [], errs = [];
  const mk = (tag, type = 1) => { const n = new VNode(tag); n.nodeType = type; created.push(n); return n; };
  const mkEl = tag => {
    const n = mk(tag);
    /* 模拟"浏览器不支持内嵌 PDF"：iframe 停在 about:blank，父页面能读到空文档（iframeBlank 判真空的条件） */
    if (blankIframe && String(tag).toLowerCase() === 'iframe') {
      n.contentDocument = { contentType: 'text/html', body: { childNodes: [] } };
    }
    return n;
  };
  const doc = {
    createElement: tag => mkEl(tag),
    createTextNode: t => { const n = mk('#text', 3); n._text = String(t); n._hist = [n._text]; return n; },
    getElementById: id => (id === 'pv' ? root : null),
    /* pdf.js 兼容分支动态插 <script> 到 head：没有 head 这一步会抛错（表现为整片失败），
       有了它才能断言"确实去加载了 vendor 脚本" */
    head: new VNode('head'),
    addEventListener: () => {}, removeEventListener: () => {},
  };
  const win = {
    /* Chromium 特征：第二层指纹判据只在 window.chrome 存在时才启用 */
    chrome: {},
    innerWidth: 1280, innerHeight: 720, postMessage: () => {},
    addEventListener: (t, f) => { (winH[t] = winH[t] || []).push(f); }, removeEventListener: () => {},
    location: { origin: baseUrl, search: new URL(previewUrl, baseUrl).search },
  };
  win.top = win; win.self = win;
  const sandbox = {
    document: doc, window: win, location: win.location, history: { back: () => {} },
    Node: VNode, URLSearchParams, AbortController, console,
    /* 默认模拟"有内置 PDF 查看器"的主流浏览器（Chrome/Edge）：preview.js 的能力检测读它。
       没有这一项时 navigator 未定义 → canInlinePdf() 判 false → 所有用例都会掉进 pdf.js 分支。
       shellKernel=true 模拟 360 极速X：UA 是纯 Chrome、pdfViewerEnabled=true，但插件表被塞了
       16 项且没有标准 PDF 插件——第二层指纹据此判负。 */
    navigator: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
      vendor: 'Google Inc.',
      pdfViewerEnabled: noInlinePdf ? false : true,
      plugins: shellKernel
        ? Array.from({ length: 16 }, (_, i) => ({ name: 'Qihoo Plug ' + i, description: 'shell plugin', filename: 'q' + i + '.dll' }))
        : ['PDF Viewer', 'Chrome PDF Viewer', 'Chromium PDF Viewer', 'Microsoft Edge PDF Viewer', 'WebKit built-in PDF'].map(n => ({ name: n })),
      mimeTypes: { 'application/pdf': { enabledPlugin: shellKernel ? null : { name: 'PDF Viewer' } } },
    },
    Blob: class { constructor(parts = []) { this.size = parts.reduce((a, p) => a + (p?.size ?? p?.length ?? 0), 0); blobs.push(this); } },
    URL: { createObjectURL: b => `blob:preview-mock/${blobs.indexOf(b)}/${b.size}`, revokeObjectURL: u => revokes.push(u) },
    /* 定时器只登记不触发：那条"10 秒后给人工收起出口"由断言自己按，测试不必真等 10 秒 */
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    fetch: async (p, opt = {}) => {
      const headers = { ...(opt.headers || {}) };
      const isToken = String(p).includes('preview-token');
      if (isToken && cookie) headers.Cookie = cookie;
      const res = await fetch(/^https?:/i.test(p) ? p : baseUrl + p, { ...opt, headers });
      if (isToken && transformToken) {
        const j = await res.json();
        return new Response(JSON.stringify(transformToken(j)), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return res;
    },
  };
  /* preview.js 现在带 `import { cacheGet, cachePut } from './material-cache.js'`；
     vm.Script 不是模块环境，import 会直接语法失败（表现为整片"未挂 iframe"）。
     这里把那一行换成内存桩：缓存模块是浏览器 IndexedDB 实现，回归链里没有它；
     F 节对缓存的检查是读源码（键构成、容量），不依赖执行这个模块。 */
  const execSrc = jsSrc.replace(/^import[^\n]*material-cache[^\n]*$/m,
    'const cacheGet = async () => null; const cachePut = async () => {};');
  try { new vm.Script(execSrc, { filename: 'web/js/preview.js' }).runInContext(vm.createContext(sandbox)); }
  catch (e) { errs.push(String(e?.stack || e).split('\n').slice(0, 2).join(' ')); }
  const t0 = Date.now();
  let settled = false;
  while (!settled && Date.now() - t0 < timeoutMs) {
    settled = ready({ created, root });
    if (!settled) await new Promise(r => setTimeout(r, 30));
  }
  const byClass = cls => created.filter(n => n._cls.split(/\s+/).includes(cls));
  return {
    settled, errs, timers, revokes, blobs, root, winH, created,
    srcs: () => created.filter(n => n.tagName === 'IFRAME').map(n => n.getAttribute('src') || ''),
    texts: cls => byClass(cls).map(n => (n._hist.length ? n._hist.join(' ') : n.textContent)),
    has: cls => byClass(cls).length > 0,
    all: cls => byClass(cls),
    node: cls => byClass(cls)[0] || null,
    /* 进度条要按"最后一次真正被驱动的那一块"看：draw() 先挂一块自己的遮罩、bufferedPdf 又挂一块，
       前一块的条子本来就不会被推（那不是最终界面），所以只能"有一块走到 100%"这么判 */
    some: (cls, pred) => byClass(cls).some(pred),
    nodeWith: (tag, re) => created.find(n => n.tagName === tag && re.test(n.textContent)) || null,
  };
};

/* ---------------- 1. 契约：三个新下发字段与它们的唯一出处 ---------------- */
{
  const t = at.data || {};
  ok('preview-token 下发 stream_bytes / buffer_max_bytes / render_ext（取数路线与进度分母都由服务端定）',
    Number.isInteger(Number(t.stream_bytes)) && Number(t.stream_bytes) > 0
    && Number.isFinite(Number(t.buffer_max_bytes)) && Number(t.buffer_max_bytes) > 0
    && /^[a-z0-9]+$/i.test(String(t.render_ext || '')),
    `stream_bytes=${t.stream_bytes} buffer_max_bytes=${t.buffer_max_bytes} render_ext=${t.render_ext}`);
  /* 没有伴生件时这两个口径**必须**重合；不重合就说明接口在两头各算各的 */
  ok('原生 PDF：stream_bytes 与库里 size_bytes 是同一个数，render_ext 与 ext 是同一个后缀',
    Number(t.stream_bytes) === Number(t.size_bytes) && t.render_ext === t.ext,
    `size_bytes=${t.size_bytes} stream_bytes=${t.stream_bytes} ext=${t.ext}/${t.render_ext}`);
  const cfgMb = probeCfg({}, 'config.preview.bufferMaxMb');
  ok('buffer_max_bytes = config.preview.bufferMaxMb × 1MiB（上限只在服务端定义一次，界面不许写死数字）',
    Number.isFinite(cfgMb) && Number(t.buffer_max_bytes) === Math.max(0, Number(cfgMb)) * MB,
    `config=${cfgMb}MB → ${t.buffer_max_bytes}B`);
  const zeroMb = probeCfg({ PREVIEW_BUFFER_MAX_MB: '0' }, 'config.preview.bufferMaxMb');
  ok('PREVIEW_BUFFER_MAX_MB=0 被 config 认下来（"一律按区间取数"这个开关不是假的）', zeroMb === 0, `probe=${zeroMb}`);
}

/* ---------------- 2. Word 材料夹具：真上传一份 docx 并挂上伴生 PDF ----------------
   本轮修的缺陷（伴生 PDF 的 ext 还是 docx → 预览地址不带 #toolbar=0 → 查看器的下载按钮露出来）
   在演示库里没有样本：库里 21 个版本全是 PDF。所以这里现造一份——副本跑法下只动副本，
   没设 FIXTURE_DB 时开头打一行"正在写演示库"的警告（与其余会写库的脚本同一口径）。 */
let wordVer = fixtureVer;
{
  warnIfDemoDbWritable(dbPath, { script: 'check-preview.mjs', action: '新建一份 Word 材料并挂伴生 PDF（只为回归造样本）' });
  if (!wordVer) {
    const mkMat = await admin.json('/api/materials', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ project_id: ver.project_id, kind: 'annex', name: '回归夹具-Word 材料（带伴生 PDF）', extra: true }) /* 附件要求项已有 1 份：这份夹具是评审过程中的临时补充，按额外材料登记 */ });
    const matId = mkMat.data?.material?.id;
    /* 最小合法 docx：空 zip（PK\x05\x06 开头，lib/file-signature.mjs 认它）——夹具只要"内容与后缀相配" */
    const docx = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)]);
    const fd = new FormData();
    fd.append('file', new Blob([docx], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), '回归夹具-Word材料.docx');
    fd.append('change_type', 'supplement');            // 补充附件：不触发重评，别把这份评审对象的专家任务一起搅了
    fd.append('note', '预览回归夹具');
    const up = matId ? await admin.json(`/api/materials/${matId}/versions`, { method: 'POST', body: fd }) : { status: mkMat.status, data: null };
    /* 伴生 PDF 故意做成与 docx 不同的大小：两个字节数一样就分不出接口报的到底是哪一份 */
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n' + 'x'.repeat(600), 'latin1');
    const fd2 = new FormData();
    fd2.append('file', new Blob([pdf], { type: 'application/pdf' }), '回归夹具-伴生PDF.pdf');
    const vid = up.data?.version_id || null;
    const att = vid ? await admin.json(`/api/materials/versions/${vid}/preview-file`, { method: 'POST', body: fd2 }) : { status: 0, data: null };
    wordVer = att.status === 200 ? vid : null;
    ok('夹具就绪：新建 Word 材料 → 上传 docx 版本 → 挂上伴生 PDF',
      !!wordVer, `${mkMat.status}/${up.status}/${att.status} version=${wordVer || '无'}`);
  } else {
    ok('夹具就绪：新建 Word 材料 → 上传 docx 版本 → 挂上伴生 PDF',
      true, `复用上一次的夹具 version=${wordVer}（重跑不重复堆版本）`);
  }
}
const wt = wordVer ? await admin.json(`/api/materials/versions/${wordVer}/preview-token`) : { status: 0, data: null };
{
  const t = wt.data || {};
  ok('伴生 PDF：ext 仍是上传时的 docx，render_ext 才是渲染用的 pdf（本轮修的正是这一对）',
    wt.status === 200 && t.ext === 'docx' && t.render_ext === 'pdf', `${wt.status} ext=${t.ext} render_ext=${t.render_ext}`);
  ok('伴生 PDF 的 stream_bytes 取的是伴生件的实际字节，与库里 size_bytes 明确不是一个数',
    Number(t.stream_bytes) > 0 && Number(t.size_bytes) === DOCX_BYTES && Number(t.stream_bytes) !== Number(t.size_bytes),
    `size_bytes=${t.size_bytes} stream_bytes=${t.stream_bytes}`);
}

/* ---------------- 3. 进度分母：界面显示的总数必须等于实际会发出去的字节 ---------------- */
const takeBytes = async res => { try { return (await res.arrayBuffer()).byteLength; } catch { return -1; } };
for (const [label, tok] of [['原生 PDF', at.data], ['伴生 PDF', wt.data]]) {
  if (!tok?.file_url) continue;
  const full = await admin.req(tok.file_url);                       // 不发 Range = 整份取进来那条路的取法
  const cl = Number(full.headers.get('content-length'));
  const got = await takeBytes(full);
  const rng = await admin.req(tok.file_url, { headers: { Range: 'bytes=0-1023' } });
  const cr = String(rng.headers.get('content-range') || '');
  await takeBytes(rng);
  ok(`${label}：整份取数（不发 Range）回 200 且带 Content-Length，与 stream_bytes 是同一个数`,
    full.status === 200 && cl > 0 && cl === Number(tok.stream_bytes) && got === cl,
    `${full.status} Content-Length=${cl} stream_bytes=${tok.stream_bytes} 实际读到=${got}B`);
  ok(`${label}：同一地址发 Range 仍回 206，Content-Range 的总量也是同一个数（按页取数没被整份取数挤掉）`,
    rng.status === 206 && Number(cr.split('/')[1]) === Number(tok.stream_bytes), `${rng.status} ${cr}`);
}

/* ---------------- 4. 前端两条取数路：PDF 的 iframe 地址一律带 #toolbar=0 ----------------
   走哪条路完全由接口下发的 buffer_max_bytes / stream_bytes 决定；夹具只在"把上限压到比材料还小"
   这一个字段上改写值——那正是服务端把 PREVIEW_BUFFER_MAX_MB 配成极小值时会发出去的同一个字段。 */
const runOn = (token, opt = {}) => runPreviewPage({
  baseUrl: BASE, cookie: admin.cookieHeader(), previewUrl: token.preview_url,
  ready: ({ created }) => created.some(n => n.tagName === 'IFRAME'), ...opt,
});
{
  /* 4a 整份取进浏览器（bufferedPdf）：真把 file_url 取完，看最后挂上去的是什么地址 */
  const h = await runOn(at.data);
  const src = h.srcs()[0] || '';
  ok('整份取进来那条路：PDF 挂的是 blob 地址且带 #toolbar=0（blob 渲染不比直连多一个下载入口）',
    h.settled && /^blob:/.test(src) && src.includes(TOOLBAR_OFF), src.slice(0, 72) || `未挂 iframe（${h.errs[0] || '等满 30 秒'}）`);
  ok('整份取进来那条路：真按字节取完了——blob 的字节数 = 接口下发的 stream_bytes（界面总数与实际发出同源）',
    h.blobs.length === 1 && Number(h.blobs[0].size) === Number(at.data.stream_bytes),
    `blob=${h.blobs.map(b => b.size).join(',')}B stream_bytes=${at.data.stream_bytes}B`);
  const msg = h.texts('pv-msg').join(' | '), sub = h.texts('pv-sub').join(' | ');
  ok('进度是真的：遮罩上出现过「正在加载… N%」，收尾切到「正在渲染…」，进度条走到 100%',
    /正在加载.*\d+%/.test(msg) && /正在渲染/.test(msg) && h.some('pv-bar', n => n.style.width === '100%'),
    `${msg}｜条子=${h.all('pv-bar').map(n => n.style.width || '未动').join(',')}`);
  ok('进度文案给到"已下载 / 总量 / 平均速率"三段，且总量就是接口那个数（不让人对着黑猜）',
    /已下载 [\d.]+ MB \/ [\d.]+ MB/.test(sub) && sub.includes(`${(Number(at.data.stream_bytes) / MB).toFixed(1)} MB`)
    && /MB\/分钟/.test(sub), sub.slice(0, 96));
  ok('整份取进来那条路不挂不定长进度条（拿得到总字节还不报百分比，等于白扔信息）',
    !h.has('pv-track--indet'), '');
  (h.winH.pagehide || []).forEach(f => f());     // 收起页面：blob 地址必须还回去，否则一次点击长期占着几十 MB
  ok('预览收起时 blob 地址被 revoke（失败重试与关页面都不留内存）',
    h.revokes.length === 1 && h.revokes[0] === src.split('#')[0], `revoke=${h.revokes.join(',')}`);
}
{
  /* 4b 按区间取数（图片与"大得不适合整份取进来"的 PDF 那条路） */
  const h = await runOn(at.data, { transformToken: j => ({ ...j, buffer_max_bytes: 1 }) });
  const src = h.srcs()[0] || '';
  ok('按页取数那条路：iframe 地址同样带 #toolbar=0，且遮罩把"为什么没有百分比"说清楚',
    h.settled && src.includes(TOOLBAR_OFF) && /按页加载/.test(h.texts('pv-sub').join('')), src.slice(0, 72) || `未挂 iframe（${h.errs[0] || '等满 30 秒'}）`);
  ok('按页取数那条路：进度条是不定长滚动，且不谎报百分比',
    h.has('pv-track--indet') && !/正在加载.*\d+%/.test(h.texts('pv-msg').join('')), '');
  /* 查看器的 load 在内置 PDF 查看器上并不总是及时，十秒后必须给人工收起的出口。
     2026-11-26 修正：iframe 必须**一开始就随遮罩入文档**（游离 iframe 在 Chromium 里不导航，
     load 永不来，旧契约"点一下才进容器"正是云端 79MB 附件卡在“正在按页加载”的死锁本身）；
     收出口只隐藏遮罩，不挪动 iframe——同一文档里挪动会让 PDF 被取第二遍。 */
  h.timers.filter(t => t.ms >= 4000).forEach(t => t.fn());
  const btn = h.nodeWith('BUTTON', /已经打开了/);
  const before = h.root.querySelectorAll('iframe').length;
  /* 取最后一块 .pv-load：draw() 先挂过一块自己的遮罩，frameWithMask 的遮罩是后建的，
     断言要盯的是后者（byClass 按创建顺序返回，不是 DOM 顺序）。 */
  const masks = h.all('pv-load');
  const mask = masks[masks.length - 1];
  btn?.dispatch('click');
  const after = h.root.querySelectorAll('iframe').length;
  ok('按页加载：iframe 初始就在容器里；兜底出口只隐藏遮罩、不重挂 iframe（重挂会让 PDF 被取第二遍）',
    !!btn && before === 1 && after === 1 && mask?.style.display === 'none',
    `按钮=${!!btn} 点前=${before} 点后=${after} 遮罩display=${mask?.style.display || '未隐藏'}`);
}
if (wt.data?.preview_url) {
  /* 4c 伴生 PDF（Word 上传后有 preview_key 的那种）：本轮修掉的缺陷就红在这两条上 */
  for (const [label, opt] of [['整份取进来', {}], ['按页取数', { transformToken: j => ({ ...j, buffer_max_bytes: 1 }) }]]) {
    const h = await runOn(wt.data, opt);
    const src = h.srcs()[0] || '';
    ok(`伴生 PDF（${label}）：渲染的是那份 PDF，地址必须带 #toolbar=0（Word 材料不留下载按钮）`,
      h.settled && src.includes(TOOLBAR_OFF), src.slice(0, 72) || `未挂 iframe（${h.errs[0] || '等满 30 秒'}）`);
  }
  /**
   * 反向对照：把 render_ext 从接口响应里抹掉（等价于有人把这个字段回退掉了），
   * 这一跑**必须**挂出不带 #toolbar=0 的地址。它锁的不是产品行为，而是上面两条真的敏感：
   * 过去漏掉的正是"只看 ext"，没有这条对照，将来谁删掉 render_ext，回归照旧全绿——那是最难查的一种绿。
   */
  const h = await runOn(wt.data, { transformToken: j => { const c = { ...j }; delete c.render_ext; return c; } });
  const src = h.srcs()[0] || '';
  ok('对照项（预期"丢掉 #toolbar=0"）：render_ext 一旦被删，前端立刻把伴生 PDF 当 Word 挂、工具栏露出来',
    !!src && !src.includes(TOOLBAR_OFF), src.slice(0, 72) || `未挂 iframe（${h.errs[0] || '等满 30 秒'}）`);
}

/* ---------------- 5. PREVIEW_BUFFER_MAX_MB=0：真起一台，看接口与界面各自怎么答 ----------------
   为什么非得另起实例：只读一次 config 只能证明 config 认了 0，证明不了接口把 0 原样下发，
   更证明不了前端在 0 之下仍然挂 #toolbar=0、仍然照着配置说话而不是谎称"文件较大"。 */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-prev-zero-'));
  const zeroDb = path.join(dir, 'review.db');
  const logFile = path.join(dir, 'instance.log');
  let child = null, zeroBase = '', mine = false, ztok = null, ck = '', port = 0;
  try {
    /* 库从副本再 VACUUM 一份独立文件：不与副本实例抢同一个 sqlite 文件；storage 只读共用那一份 */
    const srcDb = new DatabaseSync(dbPath, { readOnly: true });
    try { srcDb.prepare('VACUUM INTO ?').run(zeroDb); } finally { srcDb.close(); }
    const portBusy = p => new Promise(res => {
      const s = net.connect({ host: '127.0.0.1', port: p });
      s.setTimeout(400);
      s.once('connect', () => { s.destroy(); res(true); });
      s.once('timeout', () => { s.destroy(); res(false); });
      s.once('error', () => { s.destroy(); res(false); });
    });
    const basePort = Number(process.env.PORT || 8788);
    for (let p = basePort + 1; p <= basePort + 12 && !port; p++) if (!await portBusy(p)) port = p;
    if (port) {
      const env = {
        ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', NODE_ENV: 'local',
        DB_FILE: zeroDb, STORAGE_DIR: process.env.STORAGE_DIR || path.join(ROOT_DIR, 'storage'),
        BACKUP_DIR: path.join(dir, 'backups'), BACKUP_ENABLED: 'off', SEED_ON_START: 'false',
        AUTH_SECRET: crypto.randomBytes(32).toString('hex'),   // 本轮实例自己的会话密钥：不复用副本那把，也不落文件
        ERROR_LOG_FILE: path.join(dir, 'errors.log'), AUDIT_FALLBACK_FILE: path.join(dir, 'audit-fallback.jsonl'),
        PREVIEW_BUFFER_MAX_MB: '0',                            // 本轮唯一要验的开关
      };
      fs.mkdirSync(env.BACKUP_DIR, { recursive: true });
      const lg = fs.openSync(logFile, 'w');
      child = spawn(process.execPath, [path.join(ROOT_DIR, 'server', 'index.mjs')], { cwd: ROOT_DIR, env, stdio: ['ignore', lg, lg] });
      zeroBase = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 120 && !mine; i++) {
        await new Promise(r => setTimeout(r, 250));
        try {
          const hj = await (await fetch(`${zeroBase}/api/health`)).json();
          if (hj?.ok !== true) continue;
          /* "有东西应答"不等于"应答的是我刚起的这台"：端口被残留实例占着时，环境参数全是别人的。
             磁盘绝对路径已从免登录的 /api/health 撤下（2026-11-07 安全审阅），
             所以这条身份核验改成"先登进来，再看管理员健康详情的磁盘水位里有没有本轮临时目录"。 */
          const lr = await fetch(`${zeroBase}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ login_name: 'admin', password: ADMIN_PW }) });
          if (lr.status !== 200) continue;
          ck = (lr.headers.getSetCookie?.() || []).map(s => s.split(';')[0]).join('; ');
          const dj = await (await fetch(`${zeroBase}/api/health/detail`, { headers: { Cookie: ck } })).json().catch(() => null);
          mine = (dj?.disk?.volumes || []).some(v => String(v.path).replace(/\\/g, '/').toLowerCase()
            .includes(dir.replace(/\\/g, '/').toLowerCase()));
        } catch { /* 还没起来 */ }
      }
      if (mine) {
        ztok = await (await fetch(`${zeroBase}/api/materials/versions/${ver.id}/preview-token`, { headers: { Cookie: ck } }))
          .json().catch(() => null);
      }
    }
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').replace(/\s+/g, ' ').slice(-130) : '';
    ok('PREVIEW_BUFFER_MAX_MB=0 的一次性实例起来了，且应答的确实是这一台（健康探针的磁盘水位里有本轮临时目录）',
      !!port && mine, port ? `端口 ${port}，应答者含本轮目录=${mine}${log ? '｜日志末尾：' + log : ''}` : '周边端口全被占用，无法另起实例');
    ok('开关为 0 时接口把 buffer_max_bytes 原样下发成 0（不是回落成默认 60MB，也不是干脆不下发）',
      Number(ztok?.buffer_max_bytes) === 0, JSON.stringify({ buffer_max_bytes: ztok?.buffer_max_bytes, stream_bytes: ztok?.stream_bytes }));
    if (mine && ztok?.preview_url) {
      const h = await runPreviewPage({ baseUrl: zeroBase, cookie: ck, previewUrl: ztok.preview_url,
        ready: ({ created }) => created.some(n => n.tagName === 'IFRAME') });
      const src = h.srcs()[0] || '', sub = h.texts('pv-sub').join(' ');
      ok('开关为 0 时界面一律走按区间取数，URL 仍带 #toolbar=0，文案照配置说话而不谎称"文件较大"',
        src.includes(TOOLBAR_OFF) && /按页加载/.test(sub) && !/较大/.test(sub), `${src.slice(0, 56)}｜${sub.slice(0, 44)}`);
    } else {
      ok('开关为 0 时界面一律走按区间取数，URL 仍带 #toolbar=0，文案照配置说话而不谎称"文件较大"',
        false, '上面那台实例没起来，本条无从验证（不放宽判据，直接红）');
    }
  } finally {
    try { child?.kill(); } catch { /* 收不掉就算了，本脚本不强杀别人的进程 */ }
    for (let i = 0; i < 6; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await new Promise(r => setTimeout(r, 250)); } }
  }
}

/* ---------------- 6. 接口侧的不可下载口径没被放宽 ---------------- */
{
  for (const [label, tok] of [['原生 PDF', at.data], ['伴生 PDF', wt.data]]) {
    if (!tok?.file_url) continue;
    const r = await admin.req(tok.file_url);
    const cd = String(r.headers.get('content-disposition') || '');
    const ct = String(r.headers.get('content-type') || '');
    await takeBytes(r);
    ok(`${label}：stream 仍是 inline + no-store + nosniff，类型只由服务端白名单派生（"只可预览不可下载"没松口）`,
      /^inline/i.test(cd) && /no-store/i.test(String(r.headers.get('cache-control') || ''))
      && /^nosniff$/i.test(String(r.headers.get('x-content-type-options') || '')) && /^application\/pdf$/i.test(ct), cd.slice(0, 46));
    if (label === '伴生 PDF') {
      ok('伴生 PDF 下发的文件名后缀是渲染那份的 .pdf（与 render_ext 同一个出处，不是前后端各写一遍）',
        /\.pdf"/i.test(cd), cd.slice(0, 60));
    }
  }
  /* 判据要分清：stream 本来就是给预览吐 PDF 正文的，"能取到字节"不算泄漏；
     真泄漏是**多出一条把正文标成 attachment 的路由**，或某个新路径 200 且直接吐出 PDF 文件体。 */
  const routes = [
    `/api/materials/versions/${ver.id}/download`, `/api/materials/download/${ver.id}`,
    `/api/materials/versions/${ver.id}/file`, `/api/materials/stream/${ver.id}/download?t=${encodeURIComponent(at.data.token)}`,
  ];
  const leaked = [];
  for (const p of routes) {
    const r = await admin.req(p);
    const buf = Buffer.from(await r.arrayBuffer());
    const cd = String(r.headers.get('content-disposition') || '');
    if (r.status === 200 && (/attachment/i.test(cd) || buf.subarray(0, 5).toString('latin1') === '%PDF-')) leaked.push(`${p}→${r.status} ${cd.slice(0, 24)}`);
  }
  ok('材料没有下载路由：四个可能的下载路径都拿不到 attachment 与 PDF 正文（blob 那条路没顺手开出新的取文件口子）',
    leaked.length === 0, leaked.join(' | ') || `全部非 200 无正文（含 ${routes.length} 个候选）`);
  const disguised = [
    `/api/materials/stream/${ver.id}?t=${encodeURIComponent(at.data.token)}&disposition=attachment`,
    `/api/materials/stream/${ver.id}?t=${encodeURIComponent(at.data.token)}&download=1`,
  ];
  const attached = [];
  for (const p of disguised) {
    const r = await admin.req(p);
    const cd = String(r.headers.get('content-disposition') || '');
    if (/attachment/i.test(cd)) attached.push(`${p.split('?')[1]}→${cd.slice(0, 24)}`);
    await takeBytes(r);
  }
  ok('拿查询参数伪装下载（?disposition=attachment、?download=1）也换不下 inline：口径只由服务端定，不由请求方定',
    attached.length === 0, attached.join(' | '));
}

/* ---------------- 7. CSP：blob 渲染那条路必须放行 blob: ---------------- */
{
  const p2 = await admin.req(at.data.preview_url);
  const csp = String(p2.headers.get('content-security-policy') || '');
  const frameSrc = /frame-src\s+([^;]+)/i.exec(csp)?.[1] || '';
  ok('preview.html 的 CSP 里 frame-src 放行 blob:（不放行时整份取进来看起来"什么都不显示"，比黑屏更难查）',
    /(^|\s)blob:(?=\s|$)/.test(frameSrc), `frame-src=${frameSrc.trim() || '（响应头里没有 frame-src）'}`);
}

/* ---------------- 8. 写法锁（只留两条，各附理由） ---------------- */
{
  /**
   * 为什么留：遮罩这些节点"有没有被写进 DOM"上面已经用行为断言验过了，这里要验的是**样式层**——
   * 类名在场而 CSS 缺失时，进度条的宽度变化与不定长滚动都看不见，界面照样是一块黑。
   * 回归链里没有浏览器也没有 CSSOM，这一层没有行为断言可以替代。
   */
  const need = ['.pv-load', '.pv-spin', '.pv-track', '.pv-bar', '.pv-msg', '.pv-sub', '.pv-track--indet'];
  const missing = need.filter(s => !new RegExp(`\\${s}\\s*[,{ ]`).test(htmlSrc));
  ok('预览遮罩的六个节点与不定长变体在 web/preview.html 里都有 CSS 定义（写法锁：样式层无行为断言可替代）',
    missing.length === 0, missing.length ? `缺 ${missing.join(',')}` : '七条规则在场');
  /**
   * 为什么留：本机回环上几 MB 也只落成一两个 chunk，"逐块读"与"一次性 arrayBuffer()"
   * 在 blob 字节数上完全一样，行为断言分不出这两者；而"按真实到达速率刷百分比"恰恰只有前者做得到
   * （换成一次性取完就没有中途的百分比了）。只锁这一个调用点，别的一律不锁。
   */
  ok('整份取进来确实走 ReadableStream 分块读（写法锁：res.body.getReader，理由见上）',
    /res\.body\.getReader/.test(jsSrc), '');
  /* 收到 206（中间层替我们发了 Range）时**必须先 cancel 掉那条响应体**再换按页取数。
     不 cancel 的话浏览器会在后台继续把整份文件收完：那些字节既不进界面也不释放连接，
     而在途请求数是过载保护的计数对象——一次"代理插话"就悄悄占着一个额度，慢链路上还白下几十 MB。
     这条没法从 HTTP 侧复现（要有一个真会改写请求的中间层），所以锁写法与顺序：cancel 在抛 PARTIAL 之前。 */
  ok('整份取数撞上 206 时先 cancel 响应体、再退回按页取数（不留一条后台在下的整份下载）',
    /if \(res\.status === 206\)\s*\{\s*try \{\s*await res\.body\?\.cancel\(\);/.test(jsSrc)
    && jsSrc.indexOf('res.body?.cancel()') < jsSrc.indexOf("new Error('PARTIAL')"), '');
}

/* =====================================================================
 * F. 本地缓存复用（2026-10-20 需求方：切回相同材料不再重新下载）
 *
 * 这一节的大部分只能是**写法锁**，理由说在每条前面：缓存的载体是浏览器的 IndexedDB，
 * 回归链里没有 IndexedDB、也没有真实的第二次打开——"命中缓存后一个字节都不再请求"
 * 这条行为只在浏览器里成立（本轮的取证方式：真点两次，`performance.getEntriesByType('resource')`
 * 第二次为 0 条 stream 请求；机器人点的记录见需求文档 §14.4）。能用行为验的只有接口契约。
 * ===================================================================== */
head('F. 材料缓存：接口下发、缓存键、一次性强制重载');
{
  const t = at.data || {};
  const cfgCache = probeCfg({}, 'config.preview.cacheMaxMb');
  ok('preview-token 下发 viewer 与 cache_max_bytes（缓存键与容量都由服务端定，界面不写死数字）',
    String(t.viewer || '').length > 0 && Number.isFinite(Number(t.cache_max_bytes))
    && Number(t.cache_max_bytes) === Math.max(0, Number(cfgCache)) * MB,
    `viewer=${t.viewer} cache_max_bytes=${t.cache_max_bytes} config=${cfgCache}MB`);
  ok('preview-token 还下发 content_tag（缓存键的内容指纹，16 位十六进制）',
    /^[0-9a-f]{16}$/.test(String(t.content_tag || '')), `content_tag=${t.content_tag}`);
  ok('PREVIEW_CACHE_MAX_MB=0 时上限为 0（前端据此一律走网络，这是"关掉缓存"的唯一开关）',
    probeCfg({ PREVIEW_CACHE_MAX_MB: '0' }, 'config.preview.cacheMaxMb') === 0, '');
  /* 为什么是写法锁：键的构成决定"会不会串号/命中旧字节"，但只在浏览器里生效；
     键三要素（查看人 + 版本 + **内容指纹**）任何一项丢了，浏览器真点都不一定当场暴露
     （公用电脑换人、材料换内容两条都要另外造场景），所以把构成钉在源码上。
     第三项过去是"字节数"，2026-10-22 交叉复核 #3 指出等长替换时它不区分内容——
     行为侧的验证在 `test:cross` B7④⑤（换存储键前后各取一次票据，比对 content_tag）。 */
  const cacheSrc = fs.readFileSync(path.join(ROOT_DIR, 'web/js/material-cache.js'), 'utf8');
  ok('缓存键含「查看人 + 版本号 + 内容指纹」三要素（写法锁，理由见上）',
    /keyOf\s*=\s*\(\{[^)]*viewer[^)]*versionId[^)]*hash[^)]*\}\)/.test(cacheSrc)
    && /const keyOf[\s\S]{0,200}versionId[\s\S]{0,120}hash/.test(cacheSrc), '');
  ok('字节数不再单独充当内容标识（它只在记录里供 LRU 算总量）',
    !/keyOf = \(\{ viewer, versionId, bytes \}\)/.test(cacheSrc), '');
  ok('缓存键带查看人：同一台机器换账号不会命中上一位专家的字节（写法锁，理由见上）',
    /\$\{viewer \|\| ''\}/.test(cacheSrc), '');
  ok('退出登录会清空预览缓存（公用电脑不把材料留给下一个人）',
    /material-cache\.js'\)\)\.cacheClear\(\)/.test(fs.readFileSync(path.join(ROOT_DIR, 'web/js/app.js'), 'utf8')), '');
  /* 为什么是写法锁："先查缓存再 fetch"的顺序在 Node 里没有 IndexedDB 可跑；
     顺序反了的表现是"每次都下载、缓存永远命中不了"，而接口断言一条都不会红。 */
  ok('默认先查缓存、命中就不再发请求；只有 fresh=1 才跳过缓存（写法锁，理由见上）',
    /if \(cacheOn && !FRESH\)/.test(jsSrc) && /await cacheGet\(cacheKey\)/.test(jsSrc)
    && jsSrc.indexOf('await cacheGet(cacheKey)') < jsSrc.indexOf('await fetch(src'), '');
  ok('强制重载是一次性的：地址里的 fresh 用完即摘（否则一次点击把默认策略永久翻转）',
    /searchParams\.delete\('fresh'\)/.test(jsSrc) && /history\.replaceState/.test(jsSrc), '');
  /* 按钮本身要真在页面上：脚本里绑了事件而 DOM 没有，等于没有这条路 */
  ok('预览页有可点的「强制重新加载」按钮（忽略本地缓存）',
    /id="pv-reload"/.test(htmlSrc) && /getElementById\('pv-reload'\)/.test(jsSrc)
    && /searchParams\.set\('fresh', '1'\)/.test(jsSrc), '');
  /* 预览票是 bearer、会进 URL/日志：带会话取流时必须票面账号==当前登录账号，
     堵住"登录为 Y 却拿 X 的票取全文"。静态锁住这条比对，删掉即红。 */
  const matSrc = fs.readFileSync(path.join(ROOT_DIR, 'server/modules/material.routes.mjs'), 'utf8');
  ok('带会话取流时强制预览票账号与当前登录账号一致（不一致 403）',
    /req\.account && req\.account\.id !== claim\.e/.test(matSrc) && /预览链接与当前登录账号不一致/.test(matSrc));
}

/* ---- 按页加载的 iframe 必须先入文档（2026-11-26 云端 79MB 附件卡在“正在按页加载”） ---- */
head('按页加载：iframe 挂载时机');
{
  const fm = jsSrc.slice(jsSrc.indexOf('function frameWithMask'), jsSrc.indexOf('/* 本次预览的 AbortController'));
  ok('iframe 随遮罩一起入文档，load 只摘遮罩（不再是“等 load 才挂载”的死锁）',
    /bodyNode:\s*el\([^)]*frame/.test(fm) && /dismissMask/.test(fm) && !/showFrame/.test(fm), '');
}

/* ---- 零面积 CropBox 归一（2026-11-26 实际案例：封面页 /CropBox [0 0 0 0] 在 Chromium 里 0×0，表现为前两页缺失） ---- */
head('零面积 CropBox：入库前归一，不改对象偏移');
{
  const page = box => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Contents 2 0 R /CropBox ${box} /MediaBox [ 0 0 595 842 ] /Type /Page >>\nendobj\n`, 'latin1');
  const zero = page('[ 0 0 0 0 ]');
  const len = zero.length;
  const r1 = fixZeroAreaCropBox(Buffer.from(zero));
  ok('零面积 CropBox 被抹掉且字节长度不变（xref/线性化偏移不受影响）',
    r1.fixed === 1 && r1.buffer.length === len && !r1.buffer.includes('/CropBox') && /\/Type\s*\/Page/.test(r1.buffer.toString('latin1')),
    `fixed=${r1.fixed} len=${r1.buffer.length}/${len}`);
  const kept = page('[ 10 10 500 800 ]');
  const r2 = fixZeroAreaCropBox(Buffer.from(kept));
  ok('非零 CropBox（真有意的裁切）原样保留', r2.fixed === 0 && Buffer.compare(r2.buffer, kept) === 0, `fixed=${r2.fixed}`);
  const streamBody = 'x'.repeat(70000) + '/Type /Page /CropBox [0 0 0 0]';
  const inStream = Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj\n`, 'latin1');
  const r3 = fixZeroAreaCropBox(inStream);
  ok('超过 64KiB 的内容流同名字面量也不误改', r3.fixed === 0 && inStream.toString('latin1').includes('/CropBox [0 0 0 0]'), `fixed=${r3.fixed}`);
  const indirect = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Page /CropBox 2 0 R >>\nendobj\n', 'latin1');
  const r4 = fixZeroAreaCropBox(indirect);
  ok('间接 CropBox 引用原样跳过（不猜对象图）', r4.fixed === 0 && Buffer.compare(r4.buffer, indirect) === 0, `fixed=${r4.fixed}`);
  /* 交叉审查 P-04 反例：内容流里先出现 obj 字样、再有 /Type /Page + 零面积 CropBox。
     旧判据（向前最近 obj）会把它当成字典区并改坏流内容；新判据要求对象头是「数字 数字 obj」形态。 */
  const badBody = 'q BT (obj) Tj ET Q /Type /Page /CropBox [0 0 0 0]';
  const badStream = Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${badBody.length} >>\nstream\n${badBody}\nendstream\nendobj\n`, 'latin1');
  const r5x = fixZeroAreaCropBox(Buffer.from(badStream));
  ok('反例：流内 obj 字样 + 假 CropBox 不误改（内容流一个字节不动）',
    r5x.fixed === 0 && r5x.buffer.toString('latin1').includes('/CropBox [0 0 0 0]'), `fixed=${r5x.fixed}`);
  /* 交叉审查 H-02：流里放一个伪对象头 `1 0 obj << /Type /Page /CropBox [0 0 0 0] >>`，
     能骗过"最近 obj + 正则"的判据、把内容流改坏。新实现先建 stream 区间表，区间内一律不动。 */
  const fakeInner = 'stream\n1 0 obj << /Type /Page /CropBox [0 0 0 0] >>\nendstream';
  const fakeBuf = Buffer.from(`%PDF-1.7\n5 0 obj\n<< /Length ${fakeInner.length} >>\n${fakeInner}\nendobj\n`, 'latin1');
  const rf = fixZeroAreaCropBox(Buffer.from(fakeBuf));
  ok('H-02：流内伪对象头 + 假 CropBox 不误改（内容流一个字节不动）',
    rf.fixed === 0 && rf.buffer.toString('latin1').includes('/CropBox [0 0 0 0]'), `fixed=${rf.fixed}`);

  /* 交叉审查 H-02R（复审）：区间终点若只取"第一个 endstream 子串"，流内先出现一个假 endstream
     就能把后面的伪对象头露在区间外。现在要求 endstream 后紧跟 endobj，否则区间保守扩到文件尾。 */
  const tricky = 'stream\nAAAA endstream BBBB 1 0 obj << /Type /Page /CropBox [0 0 0 0] >>';
  const trickyBuf = Buffer.from(`%PDF-1.7\n5 0 obj\n<< /Length ${tricky.length} >>\n${tricky}\nendobj\n`, 'latin1');
  const rt = fixZeroAreaCropBox(Buffer.from(trickyBuf));
  ok('H-02R：流内提前出现的 endstream 子串不能把伪对象头放出区间（不误改）',
    rt.fixed === 0 && rt.buffer.toString('latin1').includes('/CropBox [0 0 0 0]'), `fixed=${rt.fixed}`);

  /* 交叉审查 M-01：零宽 / 零高 / 负宽高同样渲染不出页面，必须一并修 */
  const page2 = box => Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Contents 2 0 R /CropBox ${box} /MediaBox [ 0 0 595 842 ] /Type /Page >>\nendobj\n`, 'latin1');
  const zeroW = page2('[ 0 0 0 842 ]');
  const rW = fixZeroAreaCropBox(Buffer.from(zeroW));
  const zeroH = page2('[ 0 0 595 0 ]');
  const rH = fixZeroAreaCropBox(Buffer.from(zeroH));
  /* 倒序框（y1 > y2）在 PDF 里合法，云端 139 份材料里有 6 页就是 `[0 841.89 595.276 0]`。
     判据只认"宽或高为 0"：按 x2<=x1 判会把这 6 页正常页面抹掉（把好文件改坏）。 */
  const revBox = page2('[ 0 841.89 595.276 0 ]');
  const rR = fixZeroAreaCropBox(Buffer.from(revBox));
  const revTiny = page2('[ 100 100 10 10 ]');
  const rT = fixZeroAreaCropBox(Buffer.from(revTiny));
  ok('M-01：零宽 / 零高按无效面积修掉，倒序框（y1 > y2）原样保留',
    rW.fixed === 1 && rH.fixed === 1 && rR.fixed === 0 && rT.fixed === 0,
    `零宽=${rW.fixed} 零高=${rH.fixed} 倒序=${rR.fixed} 倒序小框=${rT.fixed}`);

  /* 交叉审查 H-01：平方级退化。40,000 个零面积 token 在旧实现里要 7.9 秒（实测曲线），
     新实现是单遍线性扫描，应稳定在几十毫秒。上限放到 800ms，既拦得住平方级，也不怕机器慢。 */
  const tok = Buffer.from('/CropBox [0 0 0 0] ', 'latin1');
  const many = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), Buffer.alloc(0), ...Array.from({ length: 40000 }, () => tok)]);
  const tH = Date.now();
  fixZeroAreaCropBox(many);
  const costH = Date.now() - tH;
  ok('H-01：40,000 个零面积 token 线性完成（< 800ms，旧实现约 7.9s）', costH < 800, `耗时 ${costH}ms · ${many.length}B`);

  /* 2026-11-27 事故回归：曾有一版改成逐字节 JS 扫描 + 手写 `(...)` 配对，28MB 要 3 秒；
     二进制流里未配对的 `(` 会让它吞到文件尾、每个对象再重扫一遍，58MB 附件把主线程烧满、
     全站请求无响应。这里造一份 8MB、含大量 `(` 与流内假字面量的缓冲，钉住"必须走原生搜索"：
     旧实现约 0.9 秒，正确实现个位数毫秒；阈值 400ms 足够区分，又不会因机器慢误报。 */
  const big8 = Buffer.alloc(8 * 1048576, 0x28);           // 全是 '('：旧实现的字面串分支会一路吞到底
  big8.write('%PDF-1.7\n1 0 obj\n<< /Length 1000 >>\nstream\n', 0, 'latin1');
  big8.write('/Type /Page /CropBox [0 0 0 0]', 4096, 'latin1');
  const t0 = Date.now();
  const r5 = fixZeroAreaCropBox(big8);
  const cost = Date.now() - t0;
  ok('大输入（8MB 含病态括号）走原生搜索：耗时 < 400ms，且流内假字面量仍不误改',
    cost < 400 && r5.fixed === 0, `耗时 ${cost}ms · fixed=${r5.fixed}`);
  const matSrc = fs.readFileSync(path.join(ROOT_DIR, 'server/services/material.mjs'), 'utf8');
  ok('入库链（linearizePdf）在任何早退分支之前调用归一，开关关闭/已线性化也修',
    /const boxed = headOk \? fixZeroAreaCropBox\(buf\)/.test(matSrc) && /cropbox_fixed/.test(matSrc), '');
}

/* ---- 无内置 PDF 查看器时的兼容渲染（2026-11-27：360 极速版 X 极速模式打开评审材料只有灰块） ---- */
head('兼容渲染：浏览器缺少内置 PDF 查看组件时用 pdf.js 画');
{
  const pvSrc = fs.readFileSync(path.join(ROOT_DIR, 'web/js/preview.js'), 'utf8');
  ok('能力检测：pdfViewerEnabled 明确为假 → 判不可内联（国产壳裁剪查看器的典型形态）',
    /navigator\.pdfViewerEnabled === false\) return false/.test(pvSrc) && /function canInlinePdf/.test(pvSrc), '');
  /* 2026-11-27 二次排查：360 极速模式里 mimeTypes 报着 application/pdf，属性探测判"支持"，
     实际仍是灰屏。所以必须按 UA 直接判负，且提供"点过即记住"的本机标记兜住 UA 伪装的情形。 */
  ok('360 系列按 UA 直接判负，且兼容模式选择记在本机（UA 伪装也能兜住）',
    /360SE\|360EE\|Qihoo\|QIHU/.test(pvSrc) && /QQBrowser\|MetaSr\|Sogou/.test(pvSrc) && /COMPAT_KEY/.test(pvSrc)
    && /localStorage\.getItem\(COMPAT_KEY\)/.test(pvSrc), '');
  ok('pdf.js 按需加载且 worker 指向本站 vendor（不依赖外网 CDN）',
    /s\.src = '\/vendor\/pdfjs\/pdf\.min\.js'/.test(pvSrc) && /workerSrc = '\/vendor\/pdfjs\/pdf\.worker.min\.js'/.test(pvSrc), '');
  ok('没有内置查看器时改走 pdf.js 逐页 canvas，而不是硬塞 iframe',
    /if \(isPdf && !canInlinePdf\(\)\)/.test(pvSrc) && /canvas\.getContext\('2d'\)/.test(pvSrc), '');
  ok('按页路径的兜底按钮可在检测误判时切到兼容模式（4 秒后出现，点过即记住本机）',
    /看不到内容？改用兼容模式/.test(pvSrc) && /onCompat: isPdf \? \(\) => pdfjsRender/.test(pvSrc)
    && /localStorage\.setItem\(COMPAT_KEY, '1'\)/.test(pvSrc), '');
  /* 2026-11-27 用户实机（360 极速X）：UA 是纯 Chrome、pdfViewerEnabled=true、contentDocument=null，
     所有自动探测都判"支持"，但实际灰屏 —— 必须有一个不依赖探测的手动出口，否则无解。 */
  ok('右下角常备出口：两条渲染路线都提供「显示异常？切换兼容模式」，点一次记住本机',
    /显示异常？切换兼容模式/.test(pvSrc) && (pvSrc.match(/offerCompat\(/g) || []).length >= 2
    && /pv-compat/.test(fs.readFileSync(path.join(ROOT_DIR, 'web/preview.html'), 'utf8')), '');
  /* 交叉审查 H-03R / M-04R / M-02R：都是"改了但没改到位"的复核项，用静态断言钉住关键写法 */
  {
    const sumSrc = fs.readFileSync(path.join(ROOT_DIR, 'server/services/summary.mjs'), 'utf8');
    ok('H-03R：汇总输入指纹覆盖 current 提交、提交表、材料 sha256 与任务状态（不再只看 updated_at）',
      /cur_sub_id/.test(sumSrc) && /SELECT id, project_id, expert_id, total_score, overall_grade, result_json, status/.test(sumSrc)
      && /SELECT v\.id, v\.project_id, v\.sha256/.test(sumSrc)
      && /SELECT t\.id, t\.project_id, t\.expert_id, t\.status, t\.active_key, t\.stage_id/.test(sumSrc)
      && /sha256\(JSON.stringify\(\{ sh, subRows, mvRows, atRows, links, panel, windows, decisions, batchRow, template/.test(sumSrc), '');
    ok('H-03R：事务内用事务执行器复核指纹（必须读到当前事务视图）',
      /summaryInputFingerprint\(batchId, stageId, groupId, x\)/.test(sumSrc) && /inputFingerprint\(t\)/.test(sumSrc), '');
    const previewSrc = fs.readFileSync(path.join(ROOT_DIR, 'web/js/preview.js'), 'utf8');
    ok('页内预览返回按钮与 Esc 共用父页关闭逻辑，不跳走评分页',
      /const backOrClose =/.test(previewSrc) && /onclick: backOrClose/.test(previewSrc)
      && /k === 'escape'\) backOrClose\(\)/.test(previewSrc) && /grs-preview-close/.test(previewSrc), '');
    const upSrc = fs.readFileSync(path.join(ROOT_DIR, 'server/services/upload.mjs'), 'utf8');
    ok('M-04R：合并认领带 updated_at 乐观锁，且崩溃后可按最终包补记 merged',
      /WHERE id=\? AND status=\? AND updated_at=\?/.test(upSrc) && /recovered: true/.test(upSrc), '');
    const jobSrc = fs.readFileSync(path.join(ROOT_DIR, 'server/services/import-job.mjs'), 'utf8');
    ok('H-04R / M-09R：取消语义闭合（末尾重读作业状态、重试放同一事务）',
      /stillOurs/.test(jobSrc) && /liveStatus === 'cancelled'/.test(jobSrc) && /不能重试失败项/.test(jobSrc), '');
    ok('M-02R：没有 IntersectionObserver 时按滚动节流渲染，而不是一次性画完所有页',
      /host\.addEventListener\('scroll'/.test(pvSrc), '');
    /* 第二轮 R-01/R-02：旧内核里 .pv-doc 可能随内容长高、实际滚动发生在 window，
       只挂 host 会漏事件；单页 render 失败也不能永久留白。 */
    ok('R-01：降级滚动同时监听 host 与 window，并按 host 是否真能滚切换视口',
      /window\.addEventListener\('scroll'/.test(pvSrc) && /hostScrolls/.test(pvSrc)
      && /removeEventListener\('scroll', onScroll, scrollOpts\)/.test(pvSrc), '');
    ok('R-02：渲染成功后才置 _painted，失败有自动重试与点击重试入口',
      /page\.render\(\{[\s\S]{0,400}ph\._painted = true/.test(pvSrc) && /pv-retry/.test(pvSrc)
      && /ph\._painting/.test(pvSrc), '');
  }

  /* 交叉审查 P-02：早先"遮罩已收起"与"决定走兼容"共用一个 settled，第一个 load 监听先置真，
     后面的空白探测与手动按钮全部 return —— 自动兜底与人工出口双双失效。两个状态必须分开。 */
  ok('P-02：空白探测与手动出口不被"遮罩已收起"拦下（dismissed / switching 分离）',
    /let dismissed = false/.test(pvSrc) && /let switching = false/.test(pvSrc)
    && /const goCompat = \(\) => \{\s*\n\s*if \(switching \|\| !onCompat\) return/.test(pvSrc), '');
  /* P-01：pdf.js 3.11 受 CVE-2024-4367 影响，必须显式关 eval（升级 4.x 会丢老内核兼容，暂不升） */
  ok('P-01：getDocument 显式 isEvalSupported:false（CVE-2024-4367 缓解）',
    (pvSrc.match(/isEvalSupported: false/g) || []).length >= 1, '');
  /* P-03：兼容渲染不再整份读进内存，改由 pdf.js 自己按区间取 + 按可见性懒渲染 */
  ok('P-03：兼容渲染走 Range 分页（url + withCredentials）且按可见性懒渲染',
    /url: src, withCredentials: true/.test(pvSrc) && /new IntersectionObserver/.test(pvSrc), '');
  /* P-05：一次加载失败不能把 rejected Promise 永久缓存，否则"重新加载"永远命中同一次失败 */
  ok('P-05：pdf.js 加载失败会重置缓存状态，重试可恢复',
    /s\.onerror = \(\) => \{ pdfjsLoading = null/.test(pvSrc), '');
  /* vendor 必须真的在 web 目录里且能被静态服务发出去——缺文件时兼容路径会 404 变成"又一块灰" */
  const vendorJs = path.join(ROOT_DIR, 'web/vendor/pdfjs/pdf.min.js');
  const vendorWk = path.join(ROOT_DIR, 'web/vendor/pdfjs/pdf.worker.min.js');
  ok('pdf.js vendor 两个文件都在（主包 + worker，legacy 构建兼容老内核）',
    fs.existsSync(vendorJs) && fs.existsSync(vendorWk)
    && fs.statSync(vendorJs).size > 200 * 1024 && fs.statSync(vendorWk).size > 500 * 1024,
    `${fs.existsSync(vendorJs) ? Math.round(fs.statSync(vendorJs).size / 1024) + 'KB' : '缺失'} / ${fs.existsSync(vendorWk) ? Math.round(fs.statSync(vendorWk).size / 1024) + 'KB' : '缺失'}`);
  if (admin) {
    const r = await admin.req('/vendor/pdfjs/pdf.min.js');
    const ct = String(r.headers.get('content-type') || '');
    ok('静态服务能发出 vendor 脚本（200 + JS MIME，避免 nosniff 下被浏览器拒执行）',
      r.status === 200 && /javascript/i.test(ct), `${r.status} ${ct}`);
  }
  /* 运行时：真的把 pdfViewerEnabled 判成 false 时，页面应当去加载 vendor 脚本而不是挂 iframe。
     （沙箱里 onload 不会触发，所以只断言"走了这条路"：无 iframe + 兼容模式文案 + 起了 script） */
  const h = await runOn(at.data, {
    noInlinePdf: true, timeoutMs: 8000,
    /* script 的地址是**属性赋值**（s.src = …）而不是 setAttribute，夹具读 src 属性就够 */
    ready: ({ created }) => created.some(n => n.tagName === 'SCRIPT' && /vendor\/pdfjs/.test(String(n.src || ''))),
  });
  ok('没有内置查看器时：起 vendor 脚本、不挂 PDF iframe、遮罩写明正在用兼容模式',
    h.settled && h.srcs().length === 0 && /兼容模式/.test(h.texts('pv-msg').join('')),
    `script=${h.settled} iframe=${h.srcs().length} 文案=${h.texts('pv-msg').join('|').slice(0, 40)}`);

  /* 第二层指纹（2026-11-27 用户实机 360 极速X：UA 纯 Chrome、pdfViewerEnabled=true、plugins 16 项）：
     插件表异常 → 直接判负走兼容渲染，不依赖 UA 也不依赖 contentDocument 探测。 */
  const hk = await runOn(at.data, {
    shellKernel: true, timeoutMs: 8000,
    ready: ({ created }) => created.some(n => n.tagName === 'SCRIPT' && /vendor\/pdfjs/.test(String(n.src || ''))),
  });
  ok('第二层指纹：插件表异常（16 项、无标准 PDF 插件）时直接走兼容渲染',
    hk.settled && hk.srcs().length === 0, `script=${hk.settled} iframe=${hk.srcs().length}`);

  /* 判据兜底（不依赖 UA）：iframe load 了但里面是空文档 → 自动切 pdf.js，无需用户点按钮。
     2026-11-27 用户实机：360 极速 X 的 UA 不含任何壳标识、按钮也没出现（走的是小文件整份取数路线，
     那条路原本没有手动出口），所以这条自动探测是最终保证。 */
  const h2 = await runOn(at.data, { blankIframe: true, timeoutMs: 8000 });
  const fr = h2.root.querySelectorAll('iframe')[0];
  fr?.dispatch('load');
  h2.timers.filter(t => t.ms >= 900).forEach(t => t.fn());
  await new Promise(r => setTimeout(r, 120));
  const switched = h2.created.some(n => n.tagName === 'SCRIPT' && /vendor\/pdfjs/.test(String(n.src || '')));
  ok('iframe 是空文档（浏览器没有查看组件）时自动切兼容渲染，不需要用户操作',
    !!fr && switched, `iframe=${!!fr} 切换=${switched}`);
}

/* 收尾：把本节造的 Word 夹具从**副本**里删掉，让该项评审对象回到本节开始前的样子。
   2026-10-22 之前这里还有一条理由——"不删的话 test:misc 会看到既有提交变 stale"，
   那条已经随判据修正消失（补挂/补充不再作废旧分），保留清理只是因为不留测试残渣。
   演示库绝不删（isDemoDb 拦一道）；下次跑 check-preview 会重新造一份。 */
if (wordVer && !isDemoDb(dbPath)) {
  try {
    const w = new DatabaseSync(dbPath);
    const mv = w.prepare('SELECT material_id FROM material_version WHERE id = ?').get(wordVer);
    if (mv?.material_id) {
      w.prepare('DELETE FROM material_version WHERE material_id = ?').run(mv.material_id);
      w.prepare('DELETE FROM material WHERE id = ?').run(mv.material_id);
    }
    w.close();
  } catch (e) { console.warn(`  · 清理 Word 夹具失败（不影响断言结论）：${e.message}`); }
}

console.log(`\n材料预览链路验收：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
