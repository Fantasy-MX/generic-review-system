/** 材料只读预览页（独立文档，被评审工作台以 iframe 引用）
 *  URL 约定：/preview.html?v=<versionId>&t=<短时票据>[&wm=<水印文案>][&name=<文件名>][&fresh=1]
 *  权限由服务端裁决：票据失效/越权时 stream 接口直接 403，本页面的防误操作拦截仅为辅助。
 */
import { cacheGet, cachePut } from './material-cache.js';

const q = new URLSearchParams(location.search);
const versionId = q.get('v') || '';
const token = q.get('t') || '';
/* `fresh=1`：这一次**不读缓存**、强制重新取一遍并覆盖缓存（预览页右下角那个重新加载按钮就带它）。
   默认不带，即"有缓存直接用"——需求方定的默认策略。 */
const FRESH = q.get('fresh') === '1';
/* 水印文字一律由服务端按票据现算（preview-token 的 watermark 字段）：
   URL 里带的东西会被浏览器历史、代理日志与截图留下，而且谁都能改写——
   拿它当水印等于让人自己签名。取不到接口时只显示这个中性占位。 */
const wmFallback = '评审材料';
const nameFallback = q.get('name') || '';

const root = document.getElementById('pv');

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') n.value = v;
    else if (k === 'disabled') n[k] = !!v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(9)) {
    if (kid === null || kid === undefined || kid === false || kid === '') continue;
    n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return n;
}
const hhmmss = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const streamUrl = t => `/api/materials/stream/${encodeURIComponent(versionId)}?t=${encodeURIComponent(t)}`;
/* 独立窗口才回退历史；页内兜底只通知父页关闭遮罩，避免把专家正在填分的评分页顶掉。 */
const backOrClose = () => {
  if (window.top === window.self) history.back();
  else { try { window.parent.postMessage({ type: 'grs-preview-close' }, window.location.origin); } catch { /* 跨域时静默失败，用户可点「关闭预览」 */ } }
};

/* ---------------- 防误操作（非权限控制） ----------------
   一律静默拦：不可下载完全由技术手段保证（无下载路由 + inline + 短票据），
   页面上不放提示文案。原先这里留着 tip() 与整段提示文字，而 tip() 早就是空实现——
   留着只会让下一个人以为"这里还会弹提示"。

   边界（2026-11-07 实测）：这些监听只作用于**本页文档**。浏览器原生 PDF 查看器在
   iframe 的独立渲染进程里，它的右键"另存为"、菜单"打印"、Ctrl+S 不会经过这里，
   所以拦不住——这正是"新窗口打开主材料仍能另存为"的根因。可用 sandbox 关掉它，
   但实测 sandbox 会让 Chrome PDF 查看器直接不渲染（只剩破损文件图标），与"保持
   授权专家在线查看"冲突，故不采用。这里的拦截只挡住顺手操作，不承担安全承诺。 */
const block = e => { e.preventDefault(); };
document.addEventListener('contextmenu', block);
document.addEventListener('keydown', e => {
  const k = (e.key || '').toLowerCase();
  if ((e.ctrlKey || e.metaKey) && ['s', 'p', 'u', 'g'].includes(k)) block(e);
  /* Esc 只在**独立窗口**里回退：同页遮罩内嵌时（新窗口被拦截的兜底路径）iframe 与顶层文档
     共用联合会话历史，history.back() 会把专家正在填分的评分页一起顶掉——那是需求 §九 明令禁止的。
     内嵌时改为通知父页关掉遮罩，遮罩自己会结算成"取消"。 */
  if (k === 'escape') backOrClose();
});
window.addEventListener('dragstart', block);
/* 打印这条另存路径靠 preview.html 的 @media print 空白页，不靠事件：
   beforeprint 是**不可取消**事件，preventDefault() 在这里是空操作，
   写上只会让人以为拦住了。 */

/* ---------------- 渲染（只留材料本体，不放任何提示条） ---------------- */
/**
 * 水印层按容器实际尺寸铺格：列数取容器宽 / 320px、行数取高 / 108px，
 * 固定 9 格在高分屏上铺不满、在窄窗里又会互相压字。窗口尺寸变化时重排。
 */
function wmLayer(wm, dark) {
  const box = el('div', { class: `pv-wm${dark ? ' light' : ''}`, 'aria-hidden': 'true' });
  const stamp = hhmmss();
  const fill = () => {
    /* 元素尚未插入文档时 clientWidth 为 0，退回 iframe 自身视口尺寸；
       不使用 requestAnimationFrame：后台标签页里 rAF 不触发，会导致水印一格都没铺上 */
    const w = box.clientWidth || window.innerWidth || 1024;
    const h = box.clientHeight || window.innerHeight || 768;
    /* 间距必须大于旋转后文字的外接框（约 210x105），否则相邻水印会互相压字；
       行数按可用高度取整，配合 space-evenly 分摊余量，避免出现被裁切的半行 */
    const cols = Math.max(1, Math.floor((w - 36) / 340));
    const rows = Math.max(1, Math.floor((h - 36) / 160));
    const n = Math.min(60, cols * rows);
    box.replaceChildren(...Array.from({ length: n }, () => el('span', {}, `${wm} · ${stamp}`)));
  };
  fill();
  window.addEventListener('resize', fill);
  return box;
}

function shell({ fileName, wm, bodyNode, dark }) {
  root.replaceChildren(el('div', { class: 'pv pv--bare' },
    el('div', { class: 'pv-bd' },
      bodyNode,
      wm ? wmLayer(wm, dark) : null)));
}

function placeholder(titleText, lines, cls) {
  return el('div', { class: 'pv-note' },
    el('div', { class: 'box' },
      el('h3', {}, titleText),
      ...lines.map(t => el('p', {}, t)),
      el('p', { style: 'margin-top:12px' },
        cls === 'retry' ? el('button', { class: 'btn sm', onclick: () => draw() }, '重新加载') : null,
        el('button', { class: 'btn sm ghost', style: 'margin-left:8px', onclick: backOrClose }, '返回评审工作台'))));
}

const MB = 1048576;
const mbOf = b => (Number(b) / MB).toFixed(1);
/* 关掉内置查看器工具栏：那上面有下载与打印，是材料唯一的下载入口。
   两条路（整份取进来 / 按区间取数）都必须带它，所以提成模块级常量而不是在某一处拼字符串。 */
const PDF_HASH = '#toolbar=0&navpanes=0&statusbar=0&view=FitH';

/**
 * 带进度的加载遮罩。
 *
 * 这一支存在的理由（云端实测 2026-10-20）：出口 4Mbps 时 11.4MB 的主材料要下 25 秒，
 * 而首字节只有 0.27 秒——**慢在带宽，不在系统**。原来的界面在这 25 秒里是一块纯黑
 * （预览底色 `#0b1420`）且没有任何反馈，`#toolbar=0` 又把查看器自带的进度一起藏了，
 * 使用的人只能判断成"卡死了"，于是反复点开、更多请求挤在一起、反而更慢。
 * 时间消不掉，但"看不见进度"是纯前端问题，可以在这里彻底解决。
 */
function loadBox(titleText, subText) {
  const msg = el('div', { class: 'pv-msg', text: titleText });
  const sub = el('div', { class: 'pv-sub', text: subText || '' });
  const bar = el('div', { class: 'pv-bar' });
  /* 秒表：转圈是"恒定不动"的动画，等待久了很容易被当成卡死。
     一行「已等待 N 秒」是唯一能证明系统还在处理、且随真实时间变化的信号。 */
  const meta = el('div', { class: 'pv-meta' });
  const box = el('div', { class: 'pv-load', role: 'status', 'aria-live': 'polite' },
    el('div', { class: 'pv-spin' }), msg, el('div', { class: 'pv-track' }, bar), sub, meta);
  const startedAt = Date.now();
  const tick = setInterval(() => {
    /* 已被下一次 shell 替换掉的遮罩：停表，别再空转 */
    if (!box.isConnected) { clearInterval(tick); return; }
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    meta.textContent = sec >= 2 ? `已等待 ${sec} 秒 · 系统正在处理，请保持页面打开` : '';
    if (sec >= 15) meta.className = 'pv-meta slow';
  }, 1000);
  return { box, msg, sub, bar, meta,
    set(pct, text, sub2) {
      bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      if (text) msg.textContent = text;
      sub.textContent = sub2 || '';
    },
    stop() { clearInterval(tick); } };
}

/** iframe 那条路（按区间取数）用的遮罩：查看器一渲染就撤，撤之前界面绝不是"无反馈的黑" */
function frameWithMask(src, { fileName, wm, title, sub, onCompat = null }) {
  const box = loadBox(title, sub);
  /* 区间取数模式下拿不到"总共还要多久"——进度条做**不定长**滚动，
     只表达"确实在动"，不承诺一个自己算不出来的百分比 */
  box.box.querySelector('.pv-track').classList.add('pv-track--indet');
  const frame = el('iframe', { src, title: fileName, loading: 'lazy', referrerPolicy: 'no-referrer' });
  /* 两个状态各管一事，不能合成一个（2026-11-27 交叉审查 P-02）：
     · dismissed = 遮罩已收起（load 到了，界面交给查看器）
     · switching = 已决定走兼容渲染（避免重复触发）
     早先两件事共用一个 settled：第一个 load 监听先把 settled 置真，紧接着的空白探测与
     手动按钮都因 settled 直接 return——自动兜底与人工出口双双失效，这正是"360 仍灰"的剩余原因。 */
  let dismissed = false;
  let switching = false;
  const dismissMask = () => {
    if (dismissed) return;
    dismissed = true;
    box.stop();
    /* 只隐藏遮罩，不摘节点、不挪 iframe：挪动会让浏览器重新加载一遍 PDF */
    box.box.style.display = 'none';
  };
  const goCompat = () => {
    if (switching || !onCompat) return;
    switching = true;
    box.stop();
    try { localStorage.setItem(COMPAT_KEY, '1'); } catch { /* 隐身模式不可写 */ }
    onCompat();
  };
  /* **先挂载、再等 load**（2026-11-26 云端 79MB 附件实测）：
     游离（未插入文档）的 iframe 在 Chromium 里不会开始导航，load 永远不会触发；
     旧写法在 load 回调里才把 iframe 放进文档，形成死锁，页面就永久停在“正在按页加载”。
     现在 iframe 随遮罩一起入文档，遮罩绝对定位盖在它上面，load 一到只摘遮罩，不挪动 iframe
     （挪动会让查看器重新加载一遍）。 */
  frame.addEventListener('load', () => {
    dismissMask();
    /* 不依赖 UA 的兜底：load 到了但里面是空文档（浏览器不支持内嵌 PDF）→ 自动切兼容渲染。
       判定见 iframeBlank 的注释；正常浏览器这里读不到文档，什么都不会发生。 */
    if (!onCompat) return;
    setTimeout(() => {
      if (switching) return;
      if (iframeBlank(frame)) goCompat();
    }, 900);
  }, { once: true });
  shell({
    fileName, wm, dark: false,
    bodyNode: el('div', { style: 'position:relative;width:100%;height:100%' }, frame, box.box),
  });
  offerCompat(onCompat);
  /* load 迟迟不来（有的壳浏览器干脆不触发）时遮罩会一直压着正文：四秒后给两个出口。
     这两个按钮**不受 dismissed 限制**——遮罩还盖着就说明没人看到正文，人工出口必须可用。 */
  setTimeout(() => {
    /* 遮罩已收起说明 load 到了：正文已经交给查看器，按钮跟着遮罩一起不出现；
       真渲染不出来还有 900ms 的自动探测与右下角的常备出口兜着。 */
    if (dismissed) return;
    box.sub.append(el('button', { class: 'btn sm ghost', style: 'margin-top:10px', onclick: dismissMask }, '已经打开了？点此收起提示'));
    if (onCompat) {
      box.sub.append(el('button', {
        class: 'btn sm', style: 'margin:8px 0 0 8px',
        onclick: goCompat,
      }, '看不到内容？改用兼容模式'));
    }
  }, 4000);
  return frame;
}

/* 本次预览的 AbortController 与 blob 地址：重新加载或页面收起时要收干净，
   否则一次失败的点击会一直占着那几十 MB，而且旧请求还会往新界面上写字。 */
let inflight = null;
let blobUrl = null;
const releaseMedia = () => {
  if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch { /* 已被回收 */ } blobUrl = null; }
};
window.addEventListener('pagehide', () => {
  try { inflight?.abort(); } catch { /* 已经在收了 */ }
  releaseMedia();
});

/* ---------------- 兼容渲染：浏览器没有内置 PDF 查看组件时用 pdf.js 自己画 ----------------
   2026-11-27 实测：360 极速版 X 一类国产壳浏览器把内置 PDF 查看器裁掉了——iframe 指向 PDF
   只得到一块空白（水印层还盖在上面，表现为"整片灰色"）。这类浏览器 navigator.mimeTypes 里
   没有 application/pdf，Chrome 94+ 还可以直接读 navigator.pdfViewerEnabled。
   与其让专家对着灰块猜，不如在检测到"没有内置查看器"时用 pdf.js 把每一页画到 canvas 上：
   不依赖任何浏览器插件，水印层与票据口径完全不变。 */

/** 该浏览器上一次被用户判定"原生查看器不可用"：记在本机，下次直接走兼容渲染，不再等兜底 */
const COMPAT_KEY = 'grs.pdf-compat';

/** 当前浏览器能不能把 PDF 直接交给内置查看器？三档判断，保守优先 */
function canInlinePdf() {
  try {
    /* 用户点过「改用兼容模式」就记住：有些 360 版本把 UA 伪装成纯 Chrome，属性探测与 UA 都不可信，
       唯一可靠的证据是"他上次在这台机器上确实看不到"。存本机 localStorage，换浏览器/清缓存后重判。 */
    try { if (localStorage.getItem(COMPAT_KEY) === '1') return false; } catch { /* 隐身模式不可写 */ }
    /* 360 系列（极速版 X / 安全版）实测：navigator.mimeTypes 里报着 application/pdf、
       甚至 pdfViewerEnabled 也可能是 undefined，但内置查看组件实际被裁掉——iframe 只得到
       一块空白（水印盖在上面就是"整片灰"）。属性探测在这类壳浏览器上不可信，按 UA 直接判负。
       代价只是 360 用户首次多下 1.4MB 兼容渲染组件（之后走缓存），换来的是真的能看。 */
    const ua = String(navigator.userAgent || '');
    /* 国产壳/套壳清单：这些内核大多裁掉了 PDF 查看组件，或版本间行为不一致——一律走兼容渲染。
       清单之外再用「结构指纹」与 contentDocument 探测兜底（UA 被伪装也能自动切换）。 */
    if (/360SE|360EE|Qihoo|QIHU|360browser|360Browser|QQBrowser|MetaSr|Sogou|LBBROWSER|Maxthon|UBrowser|HuaweiBrowser|HeyTapBrowser|MiuiBrowser|VivoBrowser|Quark|UCBrowser|baidubrowser|LieBaoFast|2345Explorer|TheWorld|Avant|GreenBrowser|TaoBrowser|Electron/i.test(ua)) return false;
    /* 第二层：结构指纹（2026-11-27 用户实机 360 极速X：UA 是纯 Chrome/132、pdfViewerEnabled=true，
       属性全说"支持"却灰屏）。原生 Chromium 94+ 的 navigator.plugins **固定 5 项**、且必含
       "* PDF Viewer"；壳浏览器常挂一堆自家插件（实测 360 报 16 项）。只在"看起来是 Chromium"
       时才用这组判据，Firefox/Safari 结构不同，不参与，避免误伤。 */
    if (window.chrome && /Chrome\//.test(ua)) {
      const plugs = Array.prototype.slice.call(navigator.plugins || []);
      const names = plugs.map(p => String((p && p.name) || ''));
      const hasStdPdf = names.some(n => /PDF Viewer/i.test(n));
      const pdfMime = (navigator.mimeTypes || {})['application/pdf'];
      const ep = pdfMime && pdfMime.enabledPlugin ? String(pdfMime.enabledPlugin.name || '') : null;
      if (names.length > 8) return false;              // 原生固定 5 项，多出来的是壳加的
      if (!hasStdPdf) return false;                     // 标准 PDF 插件项都不在，基本没戏
      if (pdfMime && pdfMime.enabledPlugin === null) return false;
      if (ep !== null && !/PDF Viewer/i.test(ep)) return false;
    }
    if (navigator.pdfViewerEnabled === true) return true;
    if (navigator.pdfViewerEnabled === false) return false;
    const mt = navigator.mimeTypes;
    if (!mt) return false;
    if (mt['application/pdf']) return true;
    return Array.prototype.some.call(mt, m => /^application\/pdf/i.test(String(m && m.type)));
  } catch { return false; }
}

/** 按需加载 pdf.js（legacy 构建，兼容老内核）；只在确实需要时才多下这 1.4MB */
let pdfjsLoading = null;
function loadPdfjs() {
  if (globalThis.pdfjsLib) return Promise.resolve(globalThis.pdfjsLib);
  if (!pdfjsLoading) {
    pdfjsLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/pdfjs/pdf.min.js';
      s.onerror = () => { pdfjsLoading = null; reject(new Error('pdf.js 加载失败')); };
      /* 成功但全局对象不在，同样视为失败：留着 rejected 的 Promise 会让"重新加载"永远命中同一次失败 */
      s.onload = () => {
        const lib = globalThis.pdfjsLib;
        if (!lib) { pdfjsLoading = null; return reject(new Error('pdf.js 未正确加载')); }
        lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.js';
        resolve(lib);
      };
      document.head.append(s);
    });
  }
  return pdfjsLoading;
}

/** iframe 里到底有没有画出来？（不依赖 UA 的兜底探测）
 *  Chromium/Safari 等把 PDF 放在独立的插件文档里：父页面读 contentDocument 得到 null 或抛 SecurityError，
 *  这就是"正常渲染"；反过来，浏览器不支持内嵌 PDF 时 iframe 往往停在 about:blank，
 *  读得到 body 且没有子节点——那就是一块空白，应该切兼容渲染。 */
function iframeBlank(frame) {
  try {
    const d = frame.contentDocument;
    if (!d) return false;                       // 插件文档 / 跨进程：视为正常
    if (/pdf/i.test(String(d.contentType || ''))) return false;
    return !d.body || d.body.childNodes.length === 0;
  } catch { return false; }                     // 访问抛错 = 跨源插件文档：正常
}

/** 同一时刻只允许一份 pdf.js 渲染：切换材料/版本时旧任务作废，别让它继续往新容器里画 */
let pdfGen = 0;
/** 上一份 pdf.js 文档的销毁函数（切材料/关页面时调用，避免旧 document 与 canvas 一直占着内存） */
let pdfDrop = null;

/** 右下角的常备出口：任何"原生渲染看起来不对"的浏览器（360极速X 就是这种：
 *  pdfViewerEnabled=true、contentDocument=null，所有探测都判"支持"，但实际是灰的）
 *  都能自己切到兼容渲染。3 秒后才淡入，正常用户几乎注意不到；点一次即记住本机（COMPAT_KEY）。 */
let compatLinkEl = null;
let compatTimer = 0;
function offerCompat(onCompat) {
  if (!onCompat) return;
  clearCompatLink();
  compatTimer = setTimeout(() => {
    if (!root.isConnected) return;
    const a = el('button', {
      class: 'pv-compat',
      title: '看不到材料内容时点这里，改用兼容方式渲染（会记住本机）',
      onclick: () => {
        try { localStorage.setItem(COMPAT_KEY, '1'); } catch { /* 隐身模式不可写 */ }
        a.remove(); compatLinkEl = null;
        onCompat();
      },
    }, '显示异常？切换兼容模式');
    document.body.append(a);
    compatLinkEl = a;
    compatTimer = 0;
  }, 3000);
}
function clearCompatLink() {
  /* N-03（复审）：定时器也要清——只清节点时，自动切换后 3 秒仍会冒出一个点了没用的按钮 */
  if (compatTimer) { clearTimeout(compatTimer); compatTimer = 0; }
  if (compatLinkEl) { compatLinkEl.remove(); compatLinkEl = null; }
}

/** 路径三：pdf.js 逐页画 canvas（容器可滚动，水印层由 shell 统一盖在上面）
 *
 *  2026-11-27 交叉审查（P-01/P-03/P-06）：
 *   · getDocument 显式 `isEvalSupported:false` —— pdf.js 3.11 受 CVE-2024-4367 影响（恶意 PDF
 *     可借字体解析执行脚本），关掉 eval 是该版本的标准缓解；升级到 4.2.67+ 需换 ESM 构建，
 *     会牺牲对老内核壳浏览器的兼容，暂不升，版本与缓解手段登记在 docs/04。
 *   · 字节不再整份读进内存：未命中缓存时用 `url: src` 让 pdf.js 自己发 Range 请求（服务端已支持 206），
 *     内存占用与页数无关，300MB 级材料也不会把壳浏览器顶崩。
 *   · 页面按可见性懒渲染（IntersectionObserver）：只画视口附近几页，滚动到哪画到哪。
 *   · 切换材料/版本时 destroy 掉旧的 loadingTask/document，并断开观察器。
 */
async function pdfjsRender({ src, fileName, wm, sizeBytes, cache }) {
  clearCompatLink();
  if (pdfDrop) { try { pdfDrop(); } catch { /* 已销毁 */ } pdfDrop = null; }
  const gen = ++pdfGen;
  const box = loadBox('正在用兼容模式打开…', sizeBytes ? `共 ${mbOf(sizeBytes)} MB` : '');
  shell({ fileName, wm, bodyNode: box.box, dark: true });
  let doc = null;
  let io = null;
  let offScroll = null;
  const dropDoc = () => {
    /* R-01：降级路径可能同时监听 host 与 window，换材料/离开时必须摘掉，
       否则旧页面的 scroll 回调会一直挂在 window 上。 */
    if (offScroll) { try { offScroll(); } catch { /* 已移除 */ } offScroll = null; }
    if (io) { try { io.disconnect(); } catch { /* 已断开 */ } io = null; }
    if (doc) { try { doc.destroy(); } catch { /* 已销毁 */ } doc = null; }
    if (pdfDrop === dropDoc) pdfDrop = null;
  };
  pdfDrop = dropDoc;
  try {
    const lib = await loadPdfjs();
    if (gen !== pdfGen) return;
    /* 缓存命中就吃缓存（切走再切回不用重下）；未命中交给 pdf.js 自己按区间取数。 */
    const cacheKey = { viewer: cache?.viewer || '', versionId, bytes: sizeBytes, hash: cache?.hash || '' };
    const cacheOn = Number(cache?.capBytes) > 0;
    let data = null;
    if (cacheOn && !FRESH) {
      const hit = await cacheGet(cacheKey);
      if (hit) data = new Uint8Array(await hit.arrayBuffer());
    }
    if (gen !== pdfGen) return;
    box.set(0, '正在读取材料…', sizeBytes ? `共 ${mbOf(sizeBytes)} MB` : '');
    const task = data
      ? lib.getDocument({ data, isEvalSupported: false })
      /* M-07（交叉审查）：云端实测到过 79MB 材料首个请求是 200 全量。pdf.js 默认会"自动预取"后续内容，
         这里关掉 autoFetch，让它只在需要某页时才发 Range（服务端已支持 206）。 */
      : lib.getDocument({ url: src, withCredentials: true, isEvalSupported: false, disableAutoFetch: true,
        onProgress: p => {
          const total = Number(p && p.total) || sizeBytes || 0;
          const loaded = Number(p && p.loaded) || 0;
          if (!total || !loaded) return;
          box.set(Math.min(100, Math.round(loaded * 100 / total)), '正在读取材料…', `${mbOf(loaded)} / ${mbOf(total)} MB`);
        } });
    doc = await task.promise;
    if (gen !== pdfGen) { dropDoc(); return; }
    /* 未命中缓存就把字节落进缓存（供下次切回秒开）：此时只有 url 路线，从 doc 里按页取字节代价高，
       这里干脆不写缓存——命中率下降一点，换来的是不再整份缓冲。 */
    const host = el('div', { class: 'pv-doc' });
    shell({ fileName, wm, bodyNode: host, dark: false });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const widthOf = () => Math.max(320, (host.clientWidth || window.innerWidth || 900) - 24);
    /* 先按第一页的比例给每一页建占位块：滚动条长度与真实页数一致，也不会一次渲染几十页 */
    const first = await doc.getPage(1);
    if (gen !== pdfGen) { dropDoc(); return; }
    const fv = first.getViewport({ scale: 1 });
    const shells = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const ph = el('div', { class: 'pv-page', style: `aspect-ratio:${fv.width} / ${fv.height}` });
      ph._pdfPage = p;
      host.append(ph);
      shells.push(ph);
    }
    /* 真正画：进入视口上下各 1 屏才渲染；切走（gen 变）就停 */
    const paintPage = async ph => {
      if (ph._painted || ph._painting || gen !== pdfGen) return;
      ph._painting = true;
      try {
        const page = await doc.getPage(ph._pdfPage);
        if (gen !== pdfGen) return;
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: (widthOf() / base.width) * dpr });
        const canvas = el('canvas', { style: 'width:100%;height:auto;display:block' });
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        ph.replaceChildren(canvas);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        if (gen !== pdfGen) return;
        /* R-02：成功后才记 _painted。原来在 render 前就置位，单页失败会永久留白，
           滚动回扫与观察器都不会再试。 */
        ph._painted = true;
        ph._tries = 0;
      } catch {
        /* 单页失败不再静默：先自动重试一次，仍失败就给一个可点击的入口。 */
        if (gen !== pdfGen) return;
        ph._tries = (ph._tries || 0) + 1;
        if (ph._tries < 2) {
          setTimeout(() => { if (gen === pdfGen && !ph._painted) void paintPage(ph); }, 700);
        } else {
          ph.replaceChildren(el('button', { class: 'pv-retry', type: 'button',
            onclick: () => { ph._tries = 0; ph._painted = false; ph._painting = false; void paintPage(ph); } },
            '本页渲染失败，点击重试'));
        }
      } finally {
        ph._painting = false;
      }
    };
    /* M-02（交叉审查）：IntersectionObserver 不是所有内核都有（离线壳浏览器尤甚）。
       有就懒渲染；没有就顺序渲染——慢一点，但绝不能让整页变成"预览加载失败"。 */
    if (typeof IntersectionObserver === 'function') {
      io = new IntersectionObserver(entries => {
        for (const e of entries) if (e.isIntersecting) { void paintPage(e.target); io.unobserve(e.target); }
      }, { root: host, rootMargin: '100% 0px' });
      shells.forEach(ph => io.observe(ph));
      /* 首屏两页先画出来，不依赖观察器的第一帧 */
      void paintPage(shells[0]);
      if (shells[1]) void paintPage(shells[1]);
    } else {
      /* M-02R（复审）：顺序画完全部页会把 220 页的高 DPI canvas 全留在 DOM 里，
         旧内核上又慢又吃内存。改成滚动节流：只画视口附近 ±1 屏，滚到哪画到哪。
         R-01（第二轮）：现代内核 `.pv-doc` 自己是滚动容器；不支持 `inset` 的旧内核里
         `.pv-doc` 会随内容长高、实际滚动发生在 window 上。这里按"host 是否真的能滚"分流，
         并把监听同时挂在 host 与 window 上——挂错容器时至少还有另一个能收到事件。 */
      const near = () => {
        const hostScrolls = host.scrollHeight > host.clientHeight + 2;
        const hr = host.getBoundingClientRect();
        const vpTop = hostScrolls ? hr.top : 0;
        const vpBottom = hostScrolls ? hr.bottom : (window.innerHeight || document.documentElement.clientHeight || 0);
        /* 上下各留一屏；视口高度取不到时退回一个固定值，绝不让判据退化成"整份都画" */
        const pad = Math.max(240, vpBottom - vpTop);
        for (const ph of shells) {
          if (ph._painted || ph._painting) continue;
          const r = ph.getBoundingClientRect();
          if (r.bottom > vpTop - pad && r.top < vpBottom + pad) void paintPage(ph);
        }
      };
      near();
      let ticking = false;
      const onScroll = () => {
        if (ticking) return;
        ticking = true;
        setTimeout(() => { ticking = false; if (gen === pdfGen) near(); }, 160);
      };
      /* R3-01：注册与移除必须用同一份第三参。老内核不认识 options 对象，会把
         `{ passive: true }` 当成 capture=true；移除时若省略第三参（默认 false）就摘不掉。
         传同一个对象：现代内核按 capture=false 匹配，老内核按 capture=true 匹配，两边都能摘。 */
      const scrollOpts = { passive: true };
      host.addEventListener('scroll', onScroll, scrollOpts);
      window.addEventListener('scroll', onScroll, scrollOpts);
      offScroll = () => {
        host.removeEventListener('scroll', onScroll, scrollOpts);
        window.removeEventListener('scroll', onScroll, scrollOpts);
      };
    }
    window.addEventListener('pagehide', dropDoc, { once: true });
  } catch (e) {
    if (gen !== pdfGen) return;
    dropDoc();
    shell({ fileName, wm, dark: true,
      bodyNode: placeholder('预览加载失败', [`无法在线显示这份材料：${e.message || '未知错误'}`, '如果反复失败，请联系管理员确认文件是否完好。'], 'retry') });
  }
}

async function draw() {
  clearCompatLink();
  /* 换材料/重载：上一份 pdf.js 文档与观察器一起收掉，别让旧 canvas 继续占内存 */
  if (pdfDrop) { try { pdfDrop(); } catch { /* 已销毁 */ } pdfDrop = null; }
  const box = loadBox('正在准备预览…', '');
  shell({ fileName: nameFallback, wm: wmFallback, bodyNode: box.box, dark: true });
  /* 尝试用当前会话重新签发票据，以拿到权威水印文案与可内联判定 */
  let info = null;
  try {
    const res = await fetch(`/api/materials/versions/${encodeURIComponent(versionId)}/preview-token`, { credentials: 'same-origin' });
    if (res.ok) info = await res.json();
  } catch { info = null; }

  const wm = (info && info.watermark) || wmFallback || '评审专家';
  const fileName = (info && info.file_name) || nameFallback || '评审材料';

  if (info && info.inline === false) {
    shell({
      fileName, wm, dark: true,
      bodyNode: placeholder('该材料暂不支持在线预览', [
        info.need_pdf
          ? '该 Word/文档材料尚未生成 PDF 预览版，请联系管理员上传预览文件后再查看。'
          : `该材料为 ${(String(info.ext || '').toUpperCase()) || '未知'} 格式，浏览器无法直接渲染，请联系管理员补充 PDF 预览版。`,
      ]),
    });
    return;
  }

  const src = info && info.file_url ? info.file_url : streamUrl(token);
  /* 关闭浏览器内置 PDF 查看器的工具栏：工具栏自带下载/打印按钮，是唯一的下载入口。
     伴生 PDF 也算 PDF（`render_ext`），这一条过去漏了，等于给 Word 材料留了个下载按钮。 */
  const isPdf = !info || String(info.render_ext || info.ext || 'pdf').toLowerCase() === 'pdf';
  const sizeBytes = Number(info?.stream_bytes) || 0;
  const bufferMax = Number(info?.buffer_max_bytes) || 0;
  const cache = { viewer: info?.viewer || '', capBytes: Number(info?.cache_max_bytes) || 0, hash: String(info?.content_tag || '') };

  /* 路线零：浏览器没有内置 PDF 查看组件（360 极速版 X 等国产壳常见）——两条 iframe 路线都会
     得到一块空白，这里改用 pdf.js 自己画。检测结果只决定"用哪种渲染"，票据与权限口径不变。 */
  if (isPdf && !canInlinePdf()) {
    await pdfjsRender({ src, fileName, wm, sizeBytes, cache });
    return;
  }

  /* 路线一：PDF 且体积在"整份取进浏览器"的上限内 —— 自己按字节流取，画出真实百分比。
     上限与体积都由服务端下发（`stream_bytes` / `buffer_max_bytes`），界面不写死任何一个数。 */
  if (isPdf && bufferMax > 0 && sizeBytes > 0 && sizeBytes <= bufferMax) {
    await bufferedPdf({ src, wm, fileName, sizeBytes, cache,
      onCompat: () => pdfjsRender({ src, fileName, wm, sizeBytes, cache }) });
    return;
  }
  /* 路线二：图片与"大得不适合整份取进来"的 PDF —— 交给查看器按区间取数。
     大文件走这条反而**首屏更快**（只取要看的那几页），所以这里不是降级，是另一种正确排法；
     界面把"为什么没有百分比"说一句实话，而不是让人对着一块黑猜。 */
  let how = sizeBytes ? `共 ${mbOf(sizeBytes)} MB` : '';
  if (isPdf && bufferMax > 0 && sizeBytes > bufferMax) {
    how = `共 ${mbOf(sizeBytes)} MB · 按页加载（只取正在看的页）。首屏通常几秒内出现，网络较慢时会久一些。`;
  } else if (isPdf && bufferMax === 0) {
    /* 部署方自己关了"整份取进浏览器"（PREVIEW_BUFFER_MAX_MB=0）：这句就不是"较大"，
       而是照着配置说话——别把管理员的开关解释成文件的问题 */
    how = '按页加载（只取正在看的页）。首屏通常几秒内出现，网络较慢时会久一些。';
  }
  frameWithMask(isPdf ? `${src}${PDF_HASH}` : src, {
    fileName, wm,
    title: isPdf ? '正在按页加载…' : '正在加载…',
    sub: how,
    /* 兜底：能力检测判错了（有 mimeTypes 但内置查看器其实不工作），10 秒后给一个入口
       直接切到 pdf.js 兼容渲染，不用让专家拿着灰屏干等或去换浏览器。 */
    onCompat: isPdf ? () => pdfjsRender({ src, fileName, wm, sizeBytes, cache }) : null,
  });
}

/** 用已经拿到的字节渲染 PDF（缓存命中与网络取完共用这一条，两处不许各写一份 iframe 拼装） */
function renderBlob(blob, { fileName, wm, onBlank = null }) {
  releaseMedia();
  blobUrl = URL.createObjectURL(blob);
  /* 这条 iframe **刻意不带 `loading: 'lazy'`**（上面按页取数那条有）：
     字节已经在内存里了，懒加载只会让浏览器再等一次可见性判定，白等一个渲染帧。
     blob 地址只在本标签页内有效，页面收起时一并 revoke；
     工具栏照旧关掉（`#toolbar=0`），下载入口仍然只由"没有下载路由 + inline + 短票据"这几件事保证 */
  const frame = el('iframe', { src: `${blobUrl}${PDF_HASH}`, title: fileName, referrerPolicy: 'no-referrer' });
  /* 与按页路径同一套探测：blob 里的 PDF 也可能因为浏览器没有查看组件而渲染成空白。
     另外覆盖最坏情况——某些壳浏览器连 load 事件都不发：2.5 秒还没 load 就当我们看不见，
     直接切兼容渲染（正常浏览器 load 早在几十毫秒内就到了，不会误伤）。 */
  if (onBlank) {
    let loaded = false;
    frame.addEventListener('load', () => {
      loaded = true;
      setTimeout(() => { if (iframeBlank(frame)) onBlank(); }, 900);
    }, { once: true });
    setTimeout(() => { if (!loaded) onBlank(); }, 2500);
  }
  shell({ fileName, wm, bodyNode: frame, dark: false });
  /* 常备出口：即使自动探测判"正常"，用户也能手动切（360极速X 就属于探测全绿但实际灰的情况） */
  offerCompat(onBlank);
}

/**
 * 整份取进浏览器再渲染：转圈 + 百分比 + 已下载/总大小，取完立刻出 PDF。
 * 无 `content-length`（反代吞了、或分块编码）时自动降级成"只显示已下载 MB"的不确定进度，
 * 不谎报百分比。
 *
 * 缓存（2026-10-20 需求方）：取到的字节按「查看人 + 版本 + 内容指纹」存进 IndexedDB，
 * 专家切走再切回同一份材料时**直接复用**，不再重新下载；`fresh=1`（预览页右下角按钮）强制重取。
 * 缓存的可用性与容量都由服务端下发（`cache_max_bytes`，0 = 关闭），界面不自己写死一个数。
 */
async function bufferedPdf({ src, wm, fileName, sizeBytes, cache, onCompat = null }) {
  const cacheKey = { viewer: cache?.viewer || '', versionId, bytes: sizeBytes, hash: cache?.hash || '' };
  const cacheOn = Number(cache?.capBytes) > 0;
  /* 空白探测触发后的切换口。L-03（交叉审查）：自动探测与右下角按钮都可能调到这里，
     没有一次性保护就会重复初始化 pdf.js（重复下载 + 新旧任务争资源）。 */
  let compatSwitched = false;
  const switchCompat = () => {
    if (!onCompat || compatSwitched) return;
    compatSwitched = true;
    clearCompatLink();
    try { localStorage.setItem(COMPAT_KEY, '1'); } catch { /* 隐身模式不可写 */ }
    onCompat();
  };
  /* 先看缓存：命中就直接出 PDF，连遮罩都不闪一下——这正是"切回来不用等"的体感来源 */
  if (cacheOn && !FRESH) {
    const hit = await cacheGet(cacheKey);
    if (hit) { renderBlob(hit, { fileName, wm, onBlank: switchCompat }); return; }
  }
  releaseMedia();
  try { inflight?.abort(); } catch { /* 没有旧请求 */ }
  const ctrl = new AbortController();
  inflight = ctrl;
  const box = loadBox('正在加载…', sizeBytes ? `共 ${mbOf(sizeBytes)} MB` : '');
  shell({ fileName, wm, bodyNode: box.box, dark: true });

  const startedAt = Date.now();
  /* 百分比的分母：先用服务端下发的 stream_bytes，响应头里真带回 content-length 就以它为准
     （两者本应相等，但反代改写、伴生 PDF 后尺寸变化都可能让库里的数旧一拍——
     以实际发出来的字节为准，界面才不会报出"99% 后又跳回 40%"） */
  let denom = Number(sizeBytes) || 0;
  let lastPaint = 0;
  const paint = (got, force) => {
    /* 每 120ms 才动一次 DOM：4Mbps 下 chunk 来得密，逐块重排反而把下载拖慢 */
    const now = Date.now();
    if (!force && now - lastPaint < 120) return;
    lastPaint = now;
    const pct = denom ? Math.min(100, Math.round(got * 100 / denom)) : 0;
    const secs = Math.max(0.001, (now - startedAt) / 1000);
    const speed = got / secs;                                  // 字节/秒，取整段平均值，够稳也够直白
    const left = denom && got > 0 ? Math.round((denom - got) / speed) : 0;
    box.set(pct,
      denom ? `正在加载… ${pct}%` : `正在加载… ${mbOf(got)} MB`,
      [
        `已下载 ${mbOf(got)} MB${denom ? ` / ${mbOf(denom)} MB` : ''}`,
        `${(speed * 60 / MB).toFixed(1)} MB/分钟`,
        left > 3 && left < 3600 ? `预计还需约 ${left >= 60 ? `${Math.round(left / 60)} 分钟` : `${left} 秒`}` : '',
      ].filter(Boolean).join(' · '));
  };

  try {
    const res = await fetch(src, { credentials: 'same-origin', signal: ctrl.signal });
    if (!res.ok) {
      /* 403/404 的正文是服务端写的中文原因（票据失效、被移出名单、材料已删除），
         能读出来就照说，读不出来退回"网络中断或预览链接已过期" */
      let why = '';
      try { why = String((await res.json())?.message || ''); } catch { /* 不是 JSON */ }
      throw new Error(why || `HTTP ${res.status}`);
    }
    /* 这一条要的是**整份**（我们没发 Range）。真收到 206 说明中间有什么东西（缓存、代理、
       或将来误加的预取脚本）替我们发了区间请求：那样拼出来的 blob 是半截 PDF，
       渲染出来就是"打得开但白页/坏页"——比退回按页取数更糟，所以直接放弃这条路。
       **但一定要把这条响应体 cancel 掉**：不读完也不关，浏览器会继续在后台把整份文件收完
       ——那份字节既不进界面也不释放连接，而在途请求数是过载保护的计数对象，
       等于一次"代理插话"就悄悄占着一个额度（慢链路上还是几十秒的带宽）。 */
    if (res.status === 206) { try { await res.body?.cancel(); } catch { /* 已经收了就算了 */ } throw Object.assign(new Error('PARTIAL'), { partial: true }); }
    const cl = Number(res.headers.get('content-length')) || 0;
    if (cl) denom = cl;
    const chunks = [];
    let got = 0;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); got += value.length;
        paint(got, false);
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      chunks.push(buf); got = buf.length;
      paint(got, true);
    }
    paint(got, true);
    box.set(100, '正在渲染…', '加载完成，正在交给查看器排版');
    box.stop();
    inflight = null;
    const blob = new Blob(chunks, { type: 'application/pdf' });
    renderBlob(blob, { fileName, wm, onBlank: switchCompat });
    /* 写缓存放在上屏之后：先让人看到 PDF，再把这几 MB 落进 IndexedDB；
       写失败（配额满、无痕模式）只是下次还要重新取，不能影响这一次阅读。
       键用的是服务端下发的**内容指纹**（`content_tag`，存储键的摘要），不再拿字节数当标识：
       同一版本被"同名覆盖"换成等长的另一份时，长度对得上、内容却不是新的（2026-10-22 交叉复核 #3）。
       `bytes` 仍然带上——它不参与键，只供 LRU 淘汰算总量。 */
    if (cacheOn) void cachePut({ ...cacheKey, bytes: denom || blob.size }, blob, cache.capBytes);
  } catch (e) {
    box.stop();
    inflight = null;
    if (String(e?.name || '') === 'AbortError') return;   // 用户自己关掉了预览，不该弹"加载失败"
    /* 收到的是区间响应：不是故障，只是这条路走不通。安静地换回按页取数，
       别把"代理改写了我没预料的东西"报成"加载失败"让人去重试 */
    if (e?.partial) {
      /* P-08：降级到按页取数时同样要带兼容兜底——否则"没有内置查看器"的浏览器
         在这里又变回一块空白，而且没有任何出口。 */
      frameWithMask(`${src}${PDF_HASH}`, { fileName, wm, title: '正在按页加载…', sub: sizeBytes ? `共 ${mbOf(sizeBytes)} MB` : '',
        onCompat: switchCompat });
      return;
    }
    shell({
      fileName, wm, dark: true,
      bodyNode: placeholder('加载失败', [
        e?.message && !/^HTTP /.test(e.message)
          ? e.message
          : '网络中断或预览链接已过期，请重试；仍打不开请返回评审工作台。',
        '本次已下载的部分不会留下痕迹，重试会从头取。',
      ], 'retry'),
    });
  }
}

/* ---------------- 强制重新加载（忽略本地缓存） ----------------
   默认策略是"有缓存直接用"，但材料在评审中途被换过、或页面显示异常时，需要一条明确的"重来一次"。
   按钮只影响这个页面这一次（`fresh=1`），不动服务端下发的缓存上限，也不影响其他材料。 */
document.getElementById('pv-reload')?.addEventListener('click', () => {
  const u = new URL(location.href);
  u.searchParams.set('fresh', '1');
  /* replace 而不是 reload：不留一条"后退回到强制重载"的历史 */
  location.replace(u.toString());
});

if (!versionId || !token) {
  shell({
    fileName: '预览链接不完整',
    wm: wmFallback,
    dark: true,
    bodyNode: placeholder('无法打开预览', [
      '预览需要同时具备材料版本号（v）与后端签发的票据（t），当前链接缺少参数。',
      '请回到评审工作台重新点击该材料。',
    ]),
  });
} else {
  /* 强制重载只用一次：把 fresh 从地址上摘掉，否则这个标签页之后每次刷新都跳过缓存，
     "默认走缓存、需要时才强制"就被一次点击永久翻转了。 */
  if (FRESH) {
    const clean = new URL(location.href);
    clean.searchParams.delete('fresh');
    try { history.replaceState(null, '', clean.toString()); } catch { /* 内嵌场景可能不允许改历史 */ }
  }
  draw();
  /* M-08（交叉审查）：pagehide 会把 pdf.js 文档与观察器销毁（并 abort 请求），
     但如果这次离开只是进了 BFCache，用户按"前进"回来时 canvas 还在、文档却没了——
     后续页再也懒渲染不出来。persisted 为真就重新初始化一遍（缓存命中，代价很小）。 */
  window.addEventListener('pageshow', e => { if (e.persisted) draw(); });
}
