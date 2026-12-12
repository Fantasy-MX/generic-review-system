/* 材料预览自检：只读探测（浏览器能力 / 登录态 / 取数链路 / 内置 PDF 渲染），不显示材料内容。
   2026-11-27 为定位"360 极速 X 打开材料只有灰色"而加。用普通脚本（非 module），最大兼容。 */
(function () {
  'use strict';
  var lines = [];
  function put(id, rows) {
    var host = document.getElementById(id);
    rows.forEach(function (r) {
      var b = document.createElement('b'); b.textContent = r[0];
      var v = document.createElement('div'); v.className = 'val';
      if (r[1] instanceof Node) v.appendChild(r[1]);
      else { v.textContent = String(r[1]); if (r[2]) v.className += ' ' + r[2]; }
      host.appendChild(b); host.appendChild(v);
      lines.push(r[0] + ': ' + (r[1] instanceof Node ? v.textContent : r[1]));
    });
  }
  function chip(text, cls) { var s = document.createElement('span'); s.textContent = text; if (cls) s.className = cls; return s; }
  function T0() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
  function ms(t) { return Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - t) + 'ms'; }

  /* ---- 1. 浏览器 ---- */
  var ua = navigator.userAgent || '';
  var mt = navigator.mimeTypes || [];
  var hasPdfMime = !!(mt['application/pdf'] || Array.prototype.some.call(mt, function (m) { return m && /^application\/pdf/i.test(String(m.type)); }));
  put('env', [
    ['UA', ua],
    ['navigator.pdfViewerEnabled', String(navigator.pdfViewerEnabled), navigator.pdfViewerEnabled === false ? 'bad' : 'warn'],
    ['mimeTypes 里有 application/pdf', hasPdfMime ? '有' : '没有', hasPdfMime ? 'warn' : 'bad'],
    ['plugins 数量', String((navigator.plugins || []).length)],
    ['localStorage 可写', (function () { try { localStorage.setItem('__t', '1'); localStorage.removeItem('__t'); return '可以'; } catch (e) { return '不可写：' + e.message; } })()],
    ['COMPAT_KEY（上次点过兼容模式）', (function () { try { return String(localStorage.getItem('grs.pdf-compat')); } catch (e) { return '读不到'; } })()],
    ['屏幕', screen.width + '×' + screen.height + ' · DPR ' + (window.devicePixelRatio || 1)]
  ]);

  /* ---- 1b. 第二层指纹：UA 可伪装，但插件表/UA-CH 常常露出壳的痕迹 ---- */
  var plugList = Array.prototype.slice.call(navigator.plugins || []);
  var pdfMime = (navigator.mimeTypes || {})['application/pdf'];
  var enabledPlug = pdfMime && pdfMime.enabledPlugin ? pdfMime.enabledPlugin.name : null;
  var canPlay = '（无此方法）';
  try {
    var emb = document.createElement('embed');
    if (typeof emb.canPlayType === 'function') canPlay = String(emb.canPlayType('application/pdf')) || '（空）';
  } catch (e) { canPlay = '（抛错）'; }
  put('env2', [
    ['navigator.vendor', String(navigator.vendor || '(空)')],
    ['window.chrome 键', window.chrome ? Object.keys(window.chrome).join(', ') : '（没有 window.chrome）'],
    ['plugins 数量', plugList.length + (plugList.length > 8 ? '  ← 原生 Chromium 固定 5 项，多出来的是壳加的' : ''), plugList.length > 8 ? 'bad' : 'ok'],
    ['plugins 名称', plugList.map(function (p) { return p && p.name; }).join(' ｜ ') || '(空)'],
    ['plugins 描述/文件名', plugList.map(function (p) { return (p && (p.description + '/' + p.filename)) || ''; }).join(' ｜ ') || '(空)'],
    ['mimeTypes[application/pdf].enabledPlugin', enabledPlug === null ? 'null（没有插件在用）' : String(enabledPlug), enabledPlug ? 'ok' : 'bad'],
    ['embed.canPlayType(application/pdf)', canPlay],
    ['UA-CH brands', (navigator.userAgentData && navigator.userAgentData.brands)
      ? navigator.userAgentData.brands.map(function (b) { return b.brand + ' ' + b.version; }).join(' ｜ ') : '（不支持 UA-CH）']
  ]);
  /* 高熵值要异步取（部分浏览器会弹权限或直接拒绝，失败不影响结论） */
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'platformVersion', 'uaFullVersion']).then(function (h) {
        var host = document.getElementById('env2');
        var b = document.createElement('b'); b.textContent = 'UA-CH 高熵值';
        var v = document.createElement('div'); v.className = 'val';
        v.textContent = (h.fullVersionList || []).map(function (x) { return x.brand + ' ' + x.version; }).join(' ｜ ')
          + ' · platformVersion=' + (h.platformVersion || '')
          + ' · uaFullVersion=' + (h.uaFullVersion || '');
        host.appendChild(b); host.appendChild(v);
        lines.push('UA-CH 高熵值: ' + v.textContent);
        document.getElementById('out').textContent = lines.join('\n');
      }).catch(function (e) {
        lines.push('UA-CH 高熵值: 取不到（' + (e && e.message || e) + '）');
        document.getElementById('out').textContent = lines.join('\n');
      });
    }
  } catch (e) { /* 不支持就跳过 */ }

  /* ---- 4. 内置 PDF 渲染探测（先把 iframe 挂上，异步补结果） ---- */
  var probeUrl = null;
  var DATA_PDF = 'data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iajw8L1R5cGUvQ2F0YWxvZy9QYWdlcyAyIDAgUj4+ZW5kb2JqCjIgMCBvYmo8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1szIDAgUl0+PmVuZG9iagozIDAgb2JqPDwvVHlwZS9QYWdlL1BhcmVudCAyIDAgUi9NZWRpYUJveFswIDAgMzAwIDIwMF0vQ29udGVudHMgNCAwIFI+PmVuZG9iago0IDAgb2JqPDwvTGVuZ3RoIDQ0Pj5zdHJlYW0KQlQvRjEgMjQgVGYgNzAgMTAwIFRkKDEpVGoKRVQKZW5kc3RyZWFtPmVuZG9iagp0cmFpbGVyPDwvUm9vdCAxIDAgUi9TaXplIDU+PgolJUVPRgo=';
  var probe = document.getElementById('probe');
  var pdfRows = [];
  var loaded = false;
  probe.addEventListener('load', function () { loaded = true; });
  /* M-05（交叉审查）：CSP 的 frame-src 是 `'self' blob:`，不含 data:——把 data:application/pdf
     直接塞给 iframe 会被浏览器拦下，诊断页就会把"CSP 不让"误报成"浏览器不能内嵌 PDF"。
     这里改用 blob:（CSP 允许），字节仍是同一份最小 PDF。 */
  try {
    var bin = atob(DATA_PDF.split(',')[1]);
    var bytes = new Uint8Array(bin.length);
    for (var bi = 0; bi < bin.length; bi += 1) bytes[bi] = bin.charCodeAt(bi);
    probeUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    probe.src = probeUrl;
  } catch (e) {
    probe.src = DATA_PDF;   // 极端情况下退回原写法（会被 CSP 拦，但至少不报错）
  }

  /* ---- 1c. 系统会走哪条渲染路线（复刻 preview.js 的 canInlinePdf 判据，便于自查是否被误判） ---- */
  (function () {
    var ua = String(navigator.userAgent || '');
    var SHELL = /360SE|360EE|Qihoo|QIHU|360browser|360Browser|QQBrowser|MetaSr|Sogou|LBBROWSER|Maxthon|UBrowser|HuaweiBrowser|HeyTapBrowser|MiuiBrowser|VivoBrowser|Quark|UCBrowser|baidubrowser|LieBaoFast|2345Explorer|TheWorld|Avant|GreenBrowser|TaoBrowser|Electron/i;
    var path = '', why = '';
    var saved = null;
    try { saved = localStorage.getItem('grs.pdf-compat'); } catch (e) { /* 不可读 */ }
    if (saved === '1') { path = 'pdf.js 兼容渲染'; why = '本机点过「显示异常？切换兼容模式」，已记忆'; }
    else if (SHELL.test(ua)) {
      path = 'pdf.js 兼容渲染';
      why = 'UA 命中国产壳清单（' + (SHELL.exec(ua) || [''])[0] + '）——这类内核常裁掉内置 PDF 查看组件';
    } else if (window.chrome && /Chrome\//.test(ua)) {
      var names = Array.prototype.map.call(navigator.plugins || [], function (p) { return String(p && p.name || ''); });
      var hasStd = names.some(function (n) { return /PDF Viewer/i.test(n); });
      var mtp = (navigator.mimeTypes || {})['application/pdf'];
      var epn = mtp && mtp.enabledPlugin ? String(mtp.enabledPlugin.name || '') : null;
      if (names.length > 8) { path = 'pdf.js 兼容渲染'; why = '插件表异常：' + names.length + ' 项（原生 Chromium 固定 5 项）'; }
      else if (!hasStd) { path = 'pdf.js 兼容渲染'; why = '插件表里没有标准 PDF 查看项'; }
      else if (mtp && mtp.enabledPlugin === null) { path = 'pdf.js 兼容渲染'; why = 'application/pdf 没有关联插件'; }
      else if (epn !== null && !/PDF Viewer/i.test(epn)) { path = 'pdf.js 兼容渲染'; why = 'PDF 关联插件名非标准：' + epn; }
      else if (navigator.pdfViewerEnabled === false) { path = 'pdf.js 兼容渲染'; why = '浏览器自报 pdfViewerEnabled=false'; }
      else { path = '原生 iframe（内置查看器）'; why = '插件表 5 项且含标准 PDF 查看项，浏览器自报支持'; }
    } else if (navigator.pdfViewerEnabled === false) {
      path = 'pdf.js 兼容渲染'; why = '浏览器自报 pdfViewerEnabled=false';
    } else {
      var mt2 = (navigator.mimeTypes || {})['application/pdf'];
      var anyPdf = !!(mt2 || Array.prototype.some.call(navigator.mimeTypes || [], function (m) { return m && /^application\/pdf/i.test(String(m.type)); }));
      path = anyPdf ? '原生 iframe（内置查看器）' : 'pdf.js 兼容渲染';
      why = anyPdf ? '非 Chromium 内核但注册了 application/pdf（如 Firefox 内置 pdf.js）' : '没有注册 application/pdf';
    }
    put('verdict', [
      ['本机将使用', path, /pdf\.js/.test(path) ? 'warn' : 'ok'],
      ['判定原因', why],
      ['如果你在这里看到"原生"但页面仍然空白', '说明浏览器自称支持却没真的渲染——打开材料后点右下角「显示异常？切换兼容模式」即可（会记住本机）', 'warn']
    ]);
  })();

  /* ---- 2/3. 登录与材料、网络取数 ---- */
  function rowsForAuth(m) {
    put('auth', m);
  }
  var authRows = [];
  var t = T0();
  fetch('/api/auth/me', { credentials: 'same-origin' }).then(function (r) {
    authRows.push(['登录接口', r.status + '（' + ms(t) + '）', r.ok ? 'ok' : 'bad']);
    return r.ok ? r.json() : null;
  }).then(function (me) {
    var who = me && (me.user || me.account) ? ((me.user || me.account).name + ' / ' + (me.user || me.account).role) : '未登录或接口无此形状';
    authRows.push(['当前账号', who, me ? 'ok' : 'warn']);
    return fetch('/api/review/tasks', { credentials: 'same-origin' });
  }).then(function (r) {
    return r.ok ? r.json() : null;
  }).then(function (tl) {
    var task = tl && tl.tasks && tl.tasks[0];
    if (!task) { authRows.push(['待评任务', '拿不到（可能是管理员账号，请用专家账号登录后重试）', 'warn']); rowsForAuth(authRows); return null; }
    authRows.push(['首个任务', task.task_id, 'ok']);
    return fetch('/api/review/task/' + task.task_id, { credentials: 'same-origin' }).then(function (r) { return r.json(); });
  }).then(function (d) {
    var m = d && d.materials && d.materials.filter(function (x) { return x.version_id; })[0];
    if (!m) { rowsForAuth(authRows); return null; }
    authRows.push(['材料', (m.name || '') + ' · v' + (m.ver_no || '') + ' · ' + (m.version_id || ''), 'ok']);
    rowsForAuth(authRows);
    var t1 = T0();
    return fetch('/api/materials/versions/' + m.version_id + '/preview-token', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : { __status: r.status }; })
      .then(function (tk) {
        put('net', [
          ['preview-token', (tk && tk.__status ? 'HTTP ' + tk.__status : 'OK') + '（' + ms(t1) + '）', tk && tk.token ? 'ok' : 'bad'],
          ['inline（可在线预览）', String(tk && tk.inline), tk && tk.inline ? 'ok' : 'bad'],
          ['stream_bytes', String(tk && tk.stream_bytes)],
          ['buffer_max_bytes', String(tk && tk.buffer_max_bytes)]
        ]);
        if (!tk || !tk.file_url) return null;
        var t2 = T0();
        /* 只取前 32KB：验证"能不能拿到材料字节"，不把整份拉下来。
           用 arrayBuffer 而不是流式 reader——老内核不一定有 getReader，这一步只要能读到字节就够。 */
        return fetch(tk.file_url, { credentials: 'same-origin', headers: { Range: 'bytes=0-32767' } }).then(function (r) {
          var host = document.getElementById('net');
          var row = function (text, cls) {
            var b = document.createElement('b'); b.textContent = '取字节（Range 32KB）';
            var v = document.createElement('div'); v.className = 'val ' + cls;
            v.textContent = text; host.appendChild(b); host.appendChild(v);
            lines.push('取字节: ' + text);
          };
          /* M-06（交叉审查）：代理若忽略 Range 回 200，直接 arrayBuffer() 会把 79MB/300MB 整份读进内存。
             所以只有 206 才继续读，且读一块就 cancel；200 只记录"代理未支持 Range"，绝不读正文。 */
          if (r.status !== 206) {
            try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) { /* 已消费 */ }
            row('HTTP ' + r.status + '（代理未支持 Range，已放弃读取正文，避免整份下载）（' + ms(t2) + '）', 'warn');
            return null;
          }
          var cr = r.headers.get('Content-Range') || '';
          /* M-06R（复审）：206 也要真的限量——首个数据块可能远大于 32KB，且必须校验 Content-Range。
             累计到 32KB 立刻 cancel；没有流式 API 时只记录结论，不读正文（宁可不给数字，也不拉整份）。 */
          if (!/^bytes\s+0-\d+\//i.test(cr)) {
            try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) { /* 已消费 */ }
            row('HTTP 206 · 但 Content-Range 异常（' + (cr || '(无)') + '），已放弃读取', 'warn');
            return null;
          }
          if (!(r.body && r.body.getReader)) {
            try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) { /* 已消费 */ }
            row('HTTP 206 · 内核无流式读取接口，已放弃读取（不会整份下载）', 'warn');
            return null;
          }
          var reader = r.body.getReader();
          var LIMIT = 32768, got = 0;
          return (function pump() {
            return reader.read().then(function (x) {
              if (x && x.value) got += x.value.length;
              if (x && x.done) { row('HTTP 206 · Content-Range=' + cr + ' · 读到 ' + got + ' 字节（' + ms(t2) + '）', got > 0 ? 'ok' : 'bad'); return; }
              if (got >= LIMIT) {
                try { reader.cancel(); } catch (e) { /* 已关闭 */ }
                row('HTTP 206 · Content-Range=' + cr + ' · 达 ' + got + ' 字节上限即停（' + ms(t2) + '）', 'ok');
                return;
              }
              return pump();
            });
          })();
        });
      });
  }).catch(function (e) {
    authRows.push(['探测出错', String(e && e.message || e), 'bad']);
    rowsForAuth(authRows);
  });

  /* ---- 4. 结果（延迟判定） ---- */
  setTimeout(function () {
    var docReadable = '未知', blank = '未知';
    try {
      var d = probe.contentDocument;
      docReadable = d ? '可读（同源文档）' : '读不到（null，插件文档的典型形态）';
      if (d) blank = (!d.body || d.body.childNodes.length === 0) ? '是（空白）' : '否（有内容）';
    } catch (e) { docReadable = '访问抛错（跨源/插件文档）：' + e.message; }
    pdfRows = [
      ['iframe load 事件', loaded ? '已触发' : '3 秒内未触发', loaded ? 'ok' : 'bad'],
      ['contentDocument', docReadable, /null|抛错/.test(docReadable) ? 'ok' : 'bad'],
      ['是否空白', blank, blank === '是（空白）' ? 'bad' : (blank === '否（有内容）' ? 'ok' : '')],
      ['结论', (!loaded || blank === '是（空白）') ? '该浏览器不能内嵌渲染 PDF → 应走 pdf.js 兼容渲染' : '可以内嵌渲染 PDF', (!loaded || blank === '是（空白）') ? 'bad' : 'ok']
    ];
    put('pdf', pdfRows);
    document.getElementById('out').textContent = lines.join('\n');
  }, 3000);

  window.addEventListener('pagehide', function () { if (probeUrl) { try { URL.revokeObjectURL(probeUrl); } catch (e) { /* 已回收 */ } } });

  document.getElementById('copy').addEventListener('click', function () {
    var txt = lines.join('\n');
    try { navigator.clipboard.writeText(txt).then(function () { alert('已复制，直接粘给我即可'); }); }
    catch (e) { alert('复制失败，请手动选中下面的文本复制'); }
  });
})();
