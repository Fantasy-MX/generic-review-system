/** DOM 与交互原语（零依赖） */
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SVG = {
  dashboard: 'M3 3h7v7H3z M14 3h7v7h-7z M14 14h7v7h-7z M3 14h7v7H3z',
  calendar: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  layers: 'M12 2 2 7l10 5 10-5-10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z',
  users: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  panel: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  chart: 'M3 3v18h18M7 15l4-5 4 3 5-7',
  download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
  shield: 'M12 2 3 6v6c0 5 3.5 8.5 9 10 5.5-1.5 9-5 9-10V6l-9-4zM9 12l2 2 4-4',
  tasks: 'M9 6h12M9 12h12M9 18h12M3 6l1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2',
  table: 'M3 4h18v16H3zM3 10h18M9 4v16M15 4v16',
  arrowUp: 'M12 19V5M5 12l7-7 7 7',
  arrowDown: 'M12 5v14M19 12l-7 7-7-7',
  sort: 'M8 4v16M5 7l3-3 3 3M16 20V4M13 17l3 3 3-3',
};
export function icon(name, size = 20) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', size); svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', SVG[name] || SVG.folder); svg.append(path); return svg;
}
export function h(tag, props, ...kids) {
  if (typeof tag === 'function') return tag(props || {}, kids);
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'multiple') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(9)) {
    if (kid === null || kid === undefined || kid === false || kid === '') continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
export const frag = (...kids) => { const f = document.createDocumentFragment(); f.append(...kids.flat(9).filter(Boolean)); return f; };
/**
 * 安全版 append：`h()` 会过滤 null/undefined/false，但原生的 `Element.append(null)`
 * 把非 Node 参数一律转成字符串——于是"有条件才拼一块"的写法会在界面上真的印出 `null` 两个字
 * （导入结果页就是这么冒出 nullnull 的，管理员看到一头雾水）。
 * 凡是参数里可能出现 `: null` 的拼装，一律用 put(host, …) 而不是 host.append(…)。
 */
export const put = (host, ...kids) => {
  for (const k of kids.flat(9)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    host.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return host;
};
export const clear = n => { while (n && n.firstChild) n.removeChild(n.firstChild); return n; };
export const $ = sel => document.querySelector(sel);

/* ---------- 轻提示 ---------- */
export function toast(msg, type = '', ms = 3200) {
  const host = $('#toast-host');
  if (!host) { console[type === 'err' ? 'error' : 'log'](msg); return; }
  const t = h('div', { class: `toast ${type}` }, msg);
  host.append(t);
  setTimeout(() => { t.style.transition = 'opacity .25s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 260); }, ms);
}
export const toastErr = m => toast(m, 'err', 5200);
export const toastOk = m => toast(m, 'ok');

/* ---------- 弹层 ---------- */
/* 弹层打开时锁定页面滚动，栈深归零后恢复；仅内部实现，不影响调用方。 */
let modalDepth = 0, savedOverflow = '';
function pushScrollLock() {
  modalDepth++;
  if (modalDepth === 1) { savedOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; }
}
function popScrollLock() {
  modalDepth = Math.max(0, modalDepth - 1);
  if (modalDepth === 0) document.body.style.overflow = savedOverflow;
}
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * size: ''|'wide'|'xwide'；新增可选 autofocus（默认 true）与 onOpen 回调，其余签名不变。
 */
/**
 * 打开只读预览：优先新标签；拿不到新窗口（被拦截、或宿主环境不支持多标签）时，
 * 退回同页全屏遮罩内嵌 iframe —— 材料照样能看，且绝不把专家正在填写的评分页顶掉。
 */
export function openPreview(url, title = '材料预览') {
  let win = null;
  try {
    /* 不能用 features 里的 noopener：规范规定带 noopener 时 window.open 返回 null，
       新标签其实已经打开，调用方却误判为"被拦截"，于是在原页又弹一层同页预览遮罩
       （返回原窗口时看到的就是这个遮罩）。这里先正常打开拿到句柄，再立刻切断 opener。 */
    win = window.open(url, '_blank');
    if (win) { try { win.opener = null; } catch { /* 跨域时忽略 */ } }
  } catch { win = null; }
  if (win) return true;
  const frame = h('iframe', { src: url, title, style: { width: '100%', height: '78vh', border: '0', background: '#fff', display: 'block' } });
  /* 内嵌时 iframe 里的 Esc 不能 history.back()（会连评分页一起退掉），改为请父页关遮罩 */
  const onMsg = e => {
    if (e.source !== frame.contentWindow) return;
    if (e?.data?.type === 'grs-preview-close') { window.removeEventListener('message', onMsg); m.close(); }
  };
  const m = modal({
    title, size: 'xwide',
    body: h('div', {}, frame),
    footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭预览')),
    /* 关闭按钮/Esc/切页都要摘监听：只在 iframe 发消息时摘，会让每次同页预览残留一个监听 */
    onClose: () => window.removeEventListener('message', onMsg),
  });
  window.addEventListener('message', onMsg);
  return false;
}

/** 当前打开的弹层：切换页面时统一关掉，避免上一个页面的弹层残留成"幽灵窗口" */
const OPEN_MODALS = new Set();
/**
 * 关掉所有弹层（confirmBox 也走 modal，onClose 会把 Promise 以 false 结算，不会吊死）。
 *
 * closable:false 的弹层（只有首登强制改密这一处）默认**不关**：render() 一开头就调它，
 * 而登录成功的那一路会连着走两次 render()（loadMe → render，normalizeRoute 改 hash 又 render），
 * 上一版把刚弹出的强制改密自己关掉了，界面于是带着初始口令直接进入打分——
 * 强制改密这条闸就这么静默失效了。传 { force: true } 才连硬闸一起关（退出/换号用）。
 */
export function closeAllModals({ force = false } = {}) {
  [...OPEN_MODALS].forEach(c => { if (!force && c.pinned) return; try { c(); } catch { /* 忽略 */ } });
}

export function modal({ title, body, footer, size = '', closable = true, onClose, autofocus = true, onOpen } = {}) {
  const host = $('#modal-host');
  const back = document.activeElement;
  let mask;
  const close = () => {
    if (!mask.isConnected) return;
    mask.remove();
    OPEN_MODALS.delete(close);
    document.removeEventListener('keydown', onKey);
    popScrollLock();
    try { if (back && back.focus) back.focus(); } catch { /* 元素可能已卸载 */ }
    onClose && onClose();
  };
  /* OPEN_MODALS 是插入序：最后加入的就是栈顶。嵌套弹层（如基本信息校验框）
     只能由栈顶处理 Esc/Tab，否则一次按键会同时关掉两层或把焦点圈串到下层。 */
  const isTop = () => [...OPEN_MODALS].at(-1) === close;
  const onKey = e => {
    if (e.key === 'Escape' && closable) {
      /* 输入法的候选框同样吃 Esc：composition 期间（以及 IME 的 keyCode 229）按 Esc
         只是取消候选词，不能顺手把整个弹层关掉——编辑中文时那看起来就是"界面闪退"。 */
      if (e.isComposing || e.keyCode === 229) return;
      if (isTop()) close();
      return;
    }
    if (e.key !== 'Tab') return;                      // 焦点圈定在弹层内
    if (!isTop()) return;
    const items = [...mask.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null);
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1], cur = document.activeElement;
    if (e.shiftKey && (cur === first || !mask.contains(cur))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
  };
  /* 只有"按下点也在遮罩上"才算点击遮罩。输入框里拖选文字、鼠标在弹层外松开时，
     click 的 target 会变成遮罩——原写法会把整个编辑弹层关掉（表现为"一删内容就闪退"）。 */
  let pressOnMask = false;
  mask = h('div', {
    class: 'mask', role: 'dialog', 'aria-modal': 'true', 'aria-label': String(title ?? 'dialog'),
    onPointerDown: e => { pressOnMask = e.target === mask; },
    onClick: e => {
      if (e.target === mask && pressOnMask && closable) close();
      pressOnMask = false;
    },
  },
    h('div', { class: `modal ${size}` },
      h('div', { class: 'modal-hd' }, h('h3', {}, title), closable ? h('span', { class: 'x', role: 'button', tabindex: '0', title: '关闭', onClick: close, onKeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); close(); } } }, '×') : null),
      h('div', { class: 'modal-bd' }, body instanceof Node ? body : String(body ?? '')),
      footer ? h('div', { class: 'modal-ft' }, footer instanceof Node ? footer : null) : null));
  host.append(mask);
  close.pinned = !closable;          // 硬闸弹层：不参与"切页面顺手关掉"，见 closeAllModals
  OPEN_MODALS.add(close);
  document.addEventListener('keydown', onKey);
  pushScrollLock();
  if (autofocus) {
    const want = mask.querySelector('[autofocus]')
      || mask.querySelector('.modal-bd input:not([type=checkbox]):not([type=radio]):not([disabled]), .modal-bd textarea, .modal-bd select')
      || mask.querySelector('.modal-ft .btn.primary') || mask.querySelector('.modal-ft .btn');
    if (want) requestAnimationFrame(() => { try { want.focus(); } catch { /* 忽略 */ } });
  }
  onOpen && onOpen(mask);
  return { close, el: mask };
}

export function confirmBox({ title = '请确认', message, okText = '确定', danger = false, detail }) {
  return new Promise(resolve => {
    /* 结算只能发生一次，且必须由"谁先决定"的一方定值：
       点按钮会先 close()，而 close() 会触发 onClose —— 若不在这里挡住，
       onClose 的 resolve(false) 会抢在 resolve(true) 之前把 Promise 结算成"取消"，
       表现就是"点确定没反应"。 */
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const cancel = h('button', { class: 'btn', type: 'button', onClick: () => { done(false); m.close(); } }, '取消');
    const ok = h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', autofocus: danger ? true : null,
      onClick: () => { done(true); m.close(); } }, okText);
    const m = modal({ title,
      onClose: () => done(false), autofocus: !danger,
      body: h('div', {}, h('p', { class: 'modal-msg' }, message), detail ? h('div', { class: 'note' }, detail) : null),
      footer: h('div', { class: 'row end' }, cancel, ok) });
  });
}

/**
 * 表单弹层。fields: [{name,label,type,options,value,required,hint,colspan,placeholder,min,max,step,rows}]
 * type: text|textarea|number|select|checkbox|date|datetime|password|static|custom(node)
 */
export function formModal({ title, fields, submitText = '保存', size = '', intro, closable = true, onSubmit }) {
  const inputs = {};
  /* intro 允许直接给一个节点：需要把"这件事的代价"摊开给管理员看时（勾选了哪些评审对象、
     各有几条待评任务），一句话的提示条不够用，但表单本身仍然只负责收集字段。 */
  const body = h('div', {},
    intro ? (intro instanceof Node ? intro : h('div', { class: 'note' }, intro)) : null,
    h('div', { class: 'form-grid' }, ...fields.map(f => {
      const cell = buildField(f, inputs);
      if (f.colspan) cell.style.gridColumn = `1 / -1`;
      return cell;
    })));
  const err = h('div', { class: 'err-text', role: 'alert', 'aria-live': 'polite' });
  const btn = h('button', { class: 'btn primary', type: 'button' }, submitText);
  const m = modal({ title, size, body, closable,
    footer: h('div', { class: 'row between' }, err, h('div', { class: 'row' },
      closable ? h('button', { class: 'btn', onClick: () => m.close() }, '取消') : null, btn)) });
  btn.onclick = async () => {
    const values = {};
    for (const f of fields) {
      const i = inputs[f.name];
      if (!i) continue;
      values[f.name] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? (i.value === '' ? null : Number(i.value)) : i.value;
      /* 禁用的控件用户既看不到也没法填（典型：按目标状态切换显隐的"回退原因"），
         不能拿它的空值去套 required——否则向前推进会被一条隐藏字段永久拦死。 */
      if (i.disabled) continue;
      if (f.required && (values[f.name] === '' || values[f.name] === null)) { err.textContent = `${f.label} 为必填项`; i.focus(); return; }
    }
    btn.disabled = true; err.textContent = '';
    try { await onSubmit(values); m.close(); }
    catch (e) { err.textContent = e.message || '保存失败'; }
    finally { btn.disabled = false; }
  };
  return { close: m.close, modal: m };
}

function buildField(f, inputs) {
  const id = `field-${f.name}`;
  const wrap = h('div', { class: 'field' });
  let el;
  if (f.type === 'textarea') el = h('textarea', { rows: f.rows || 4, placeholder: f.placeholder || '', value: f.value ?? '', disabled: f.disabled });
  else if (f.type === 'select') {
    el = h('select', { disabled: f.disabled }, h('option', { value: '' }, f.placeholder || '请选择'),
      ...(f.options || []).map(o => h('option', { value: o.value ?? o, selected: String(o.value ?? o) === String(f.value ?? '') }, o.label ?? o)));
  } else if (f.type === 'checkbox') el = h('input', { type: 'checkbox', checked: !!f.value, disabled: f.disabled });
  else if (f.type === 'custom') el = f.node;
  else el = h('input', { id, type: f.type === 'number' ? 'number' : f.type === 'datetime' ? 'datetime-local' : f.type || 'text',
    value: f.value ?? '', placeholder: f.placeholder || '', min: f.min, max: f.max, step: f.step, disabled: f.disabled });
  if (f.type === 'checkbox') {
    el.id = id;
    wrap.append(h('label', { for: id }, f.label, f.required ? h('span', { class: 'req' }, '*') : null),
      h('label', { class: 'check', for: id }, el, f.hint || ''));
  } else {
    el.id = id;
    const label = h('label', { for: id }, f.label, f.required ? h('span', { class: 'req' }, '*') : null);
    if (f.type === 'custom') wrap.append(label, el);
    else if (el.tagName === 'TEXTAREA' && f.max) {
      const c = h('div', { class: 'counter' });
      const upd = () => { const n = el.value.replace(/\s/g, '').length; c.textContent = `${n} / ${f.max}`; c.classList.toggle('over', n > f.max); };
      el.addEventListener('input', upd); upd();
      wrap.append(label, el, c);
      inputs[f.name] = el; f._counter = upd;
      return wrap;
    }
    wrap.append(label, el);
  }
  if (f.hint && f.type !== 'checkbox') wrap.append(h('div', { class: 'sub' }, f.hint));
  inputs[f.name] = el;
  return wrap;
}

/* ---------- 列表 / 表格 ---------- */
/*
 * 签名保持兼容。可选参数：
 *   rowClass(row,i)          行样式
 *   sortable                 表头可点击排序（三态循环：默认序 → 升序 → 降序）
 *   sortKey / sortDir        初始排序列与方向
 * 列可用 sortValue(row) 指定排序取值；缺省则取 column.key 对应字段。
 * 排序开启时勾选状态按 rowKey 跟随数据行，因此 sortable 表格必须给稳定的 rowKey。
 */
export function table({ columns, rows = [], empty = '暂无数据', compact = false, onRow, selectable = false, onSelect, rowKey = 'id', className = '', rowClass, sortable = true, sortKey = null, sortDir = null, onSort = null }) {
  const cellCls = c => (c.align === 'center' ? 'center' : c.align === 'right' ? 'right' : '') + (c.mono ? ' mono' : '') + (c.nowrap ? ' nowrap' : '');
  const selected = new Set();
  const originIndex = new Map();
  rows.forEach((r, i) => originIndex.set(r, i));
  const keyOf = r => {
    if (!r) return originIndex.get(r);
    const k = typeof rowKey === 'function' ? rowKey(r) : r[rowKey];
    return k !== undefined && k !== null ? k : originIndex.get(r);
  };
  let order = null;                                   // { col: 列下标, dir: 1|-1 }

  /* 一列是否可排序：默认全表可排序；操作列/空标题列不参与。
     有 sortValue/key/sortName 用显式值；只有 render 时用渲染出的可见文本作为排序值
     （保证没有逐个视图补 sortValue 的表格也能按列排序；服务端排序列（sortName）不取文本）。 */
  const isSortableCol = c => sortable && c.sortable !== false && !!c.title && c.title !== '操作'
    && (c.sortValue || c.key || c.sortName || c.render);
  const textOf = v => {
    try {
      if (v === null || v === undefined) return null;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
      if (Array.isArray(v)) return v.map(textOf).filter(x => x !== null && x !== '').join(' ');
      if (v instanceof Node) return v.textContent || '';
      return String(v);
    } catch { return null; }
  };
  /* 只有 render 的列要靠"渲染出来的文本"排序。渲染一次会造 DOM，
     几百行 × 十几列反复排序时开销可观，因此按行对象缓存每列的文本值（WeakMap 不阻碍回收），
     换一批数据（setRows）时行对象本身变了，缓存自然失效。 */
  const sortText = new WeakMap();
  const valueOf = (c, r, i, ci) => {
    if (c.sortValue) return c.sortValue(r);
    if (c.key) return r[c.key];
    if (c.sortName) return null;
    if (!c.render) return null;
    let m = sortText.get(r);
    if (!m) { m = new Map(); sortText.set(r, m); }
    if (m.has(ci)) return m.get(ci);
    const v = textOf(c.render(r, i));
    m.set(ci, v);
    return v;
  };
  function sorted(list) {
    if (!order) return list.slice();
    const col = columns[order.col];
    /* 服务端排序：本页数据不预排，等视图按新条件重新取数。
       否则会先排当前页、再被服务端结果替换，用户会看到列表闪一下。 */
    if (onSort && col.sortName) return list.slice();
    const tagged = list.map((r, i) => ({ r, i, v: valueOf(col, r, i, order.col) }));
    const miss = v => v === null || v === undefined || v === '';
    tagged.sort((a, b) => {
      if (miss(a.v) && miss(b.v)) return a.i - b.i;
      if (miss(a.v)) return 1;                        // 空值恒排最后，方向翻转也不动它
      if (miss(b.v)) return -1;
      const na = Number(String(a.v).replace(/,/g, '')), nb = Number(String(b.v).replace(/,/g, ''));
      const d = Number.isFinite(na) && Number.isFinite(nb) && String(a.v).trim() !== '' && String(b.v).trim() !== ''
        ? na - nb
        : String(a.v).localeCompare(String(b.v), 'zh-Hans-CN');
      return (d || (a.i - b.i)) * order.dir;
    });
    return tagged.map(t => t.r);
  }

  const head = h('tr');
  const body = h('tbody');
  let headBox = null;
  let syncMobileSort = () => {};                    // 窄屏排序下拉与表头共用同一份 order

  /** 只刷新表头全选框的状态：行内勾选变化时不能整表重绘，否则会打断正在输入的分数与焦点 */
  function syncHead() {
    if (!headBox) return;
    const shown = sorted(rows);
    const n = shown.reduce((k, r) => k + (selected.has(keyOf(r)) ? 1 : 0), 0);
    headBox.checked = shown.length > 0 && n === shown.length;
    headBox.indeterminate = n > 0 && n < shown.length;
  }

  function redraw() {
    clear(head); clear(body);
    headBox = null;
    if (selectable) {
      const shown = sorted(rows);
      const box = h('input', { type: 'checkbox', 'aria-label': '全选' });
      box.onchange = e => {
        shown.forEach(r => { if (e.target.checked) selected.add(keyOf(r)); else selected.delete(keyOf(r)); });
        onSelect && onSelect([...selected]);
        redraw();                                 // 整表重绘，让行内勾选框跟上表头
      };
      head.append(h('th', { style: { width: '38px' } }, box));
      headBox = box;
    }
    columns.forEach((c, ci) => {
      const canSort = isSortableCol(c);
      const on = order && order.col === ci;
      const th = h('th', {
        style: c.width ? { width: c.width } : null,
        class: `${c.align === 'right' ? 'right' : c.align === 'center' ? 'center' : ''}${canSort ? ' srt' : ''}${on ? ' on' : ''}`,
        title: canSort ? '点击按本列排序，再点切换方向，第三次取消排序' : null,
        tabindex: canSort ? '0' : null,
        /* L-9：不设 role="button"。ARIA 规定 aria-sort 只对 columnheader/rowheader 生效，
           一旦把角色改成 button，读屏就不再播报排序状态——键盘操作由 tabindex+keydown 保留。 */
        'aria-sort': canSort ? (on ? (order.dir === 1 ? 'ascending' : 'descending') : 'none') : null,
        dataset: { label: c.title },   // 与 td 同一份列名：fixed 布局下宽度规则要挂在 th 上才生效
      }, c.title);
      if (canSort) {
        th.append(h('span', { class: 'srt-i' }, icon(on ? (order.dir === 1 ? 'arrowUp' : 'arrowDown') : 'sort', 13)));
        const flip = () => {
          /* 三态：首次按列的默认方向 → 反向 → 取消。dir 单独无法区分"首次"和"已反向"，
             所以用 step 记一次翻转，避免升序优先的列永远到不了降序。
             服务端排序（onSort + sortName）不能用 step：每次取数后视图都会重建表格，
             step 一律回 1，第三下会重新落回"首次"（升→降→升 死循环，永远退不回默认序）。
             这种列改用方向本身判状态：与默认方向相同 → 反向；已是反向 → 取消。 */
          if (!order || order.col !== ci) order = { col: ci, dir: c.sortFirst === 'desc' ? -1 : 1, step: 1 };
          else if (onSort && c.sortName) order = order.dir === (c.sortFirst === 'desc' ? -1 : 1) ? { col: ci, dir: -order.dir, step: 2 } : null;
          else if (order.step === 1) order = { col: ci, dir: -order.dir, step: 2 };
          else order = null;                          // 第三次点击回到默认顺序
          redraw();
          /* 服务端分页/搜索的列表：把排序列与方向交给视图重新取数（跨页排序）。
             其余表格不传 onSort，排序在前端当前数据上完成。 */
          if (onSort && c.sortName) onSort({ key: c.sortName, dir: order ? (order.dir === 1 ? 'asc' : 'desc') : null, column: c });
        };
        th.addEventListener('click', flip);
        th.addEventListener('keydown', e => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault(); flip();
        });
      }
      head.append(th);
    });
    sorted(rows).forEach((r, i) => {
      const tr = h('tr', { class: rowClass ? rowClass(r, i) || '' : '' },
        /* data-label 是给窄屏"表格变卡片"用的：手机上横着滚一张 10 列的表没法读，
           改成一行一张卡、每格前面带上列名。列名只在表头渲染一次，这里只是把同一份标题再挂到格子上，
           不额外造文案，也就不会出现表头与卡片标签两种说法。 */
        selectable ? h('td', { class: 'td-pick', dataset: { label: '选择' } }, h('input', { type: 'checkbox', 'aria-label': '选择本行', checked: selected.has(keyOf(r)), onclick: e => {
          e.stopPropagation(); const k = keyOf(r); e.target.checked ? selected.add(k) : selected.delete(k);
          onSelect && onSelect([...selected]); syncHead();
        } })) : null,
        ...columns.map(c => h('td', { style: c.align === 'right' ? { textAlign: 'right' } : null, class: `${cellCls(c)}${c.title ? '' : ' td-raw'}`.trim(), dataset: { label: c.title || '' } },
          c.render ? c.render(r, i) : (r[c.key] === null || r[c.key] === undefined || r[c.key] === '' ? '—' : String(r[c.key])))));
      if (onRow) { tr.style.cursor = 'pointer'; tr.addEventListener('click', () => onRow(r, i)); }
      body.append(tr);
    });
    if (!rows.length) body.append(h('tr', {}, h('td', { colspan: columns.length + (selectable ? 1 : 0) }, h('div', { class: 'empty' }, h('div', { class: 'big' }, '—'), empty))));
    syncHead();
    syncMobileSort();
  }
  if (sortable && sortKey) {
    const ci = columns.findIndex(c => c.key === sortKey || c.sortName === sortKey);
    /* 初始排序视作"已按默认方向排好一次"，所以带 step:1：
       否则 flip 里的 `order.step === 1` 恒为假，第一次点表头会直接落到"取消排序"，
       与"升→降→取消"的三态语义不符（当前没有调用方传 sortKey，属潜在边界，
       但一旦有人用上，第一下点击就是错的）。 */
    if (ci >= 0) order = { col: ci, dir: sortDir === 'asc' ? 1 : -1, step: 1 };
  }
  redraw();

  const wrap = h('div', { class: 'table-wrap' });
  if (sortable) {
    /* ≤760px 时表头被隐藏（表格变卡片），排序就没了入口。给一个只在窄屏出现的小下拉，
       选项与可排序表头同源，三态里的"取消排序"对应这里的"默认顺序"。 */
    const sortSel = h('select', { class: 'tbl-sort-mobile', 'aria-label': '排序方式' },
      h('option', { value: '' }, '默认顺序'),
      ...columns.flatMap((c, ci) => isSortableCol(c)
        ? [h('option', { value: `${ci}:asc` }, `${c.title} 升序`), h('option', { value: `${ci}:desc` }, `${c.title} 降序`)]
        : []));
    sortSel.onchange = e => {
      if (!e.target.value) order = null;
      else {
        const [ci, dir] = e.target.value.split(':');
        order = { col: Number(ci), dir: dir === 'asc' ? 1 : -1, step: 1 };
      }
      redraw();
    };
    syncMobileSort = () => { sortSel.value = order ? `${order.col}:${order.dir === 1 ? 'asc' : 'desc'}` : ''; };
    syncMobileSort();                             // 初始排序（sortKey）也要在下拉里选中
    wrap.append(sortSel);
  }
  wrap.append(h('table', { class: `tbl ${compact ? 'compact' : ''} ${className}` }, h('thead', {}, head), body));
  wrap.getSelected = () => [...selected];
  /**
   * 换一批数据重绘（前端搜索/筛选用）。
   * 保留排序状态与已选行：筛选时不该把用户刚点好的排序和勾选清掉。
   */
  wrap.setRows = next => {
    rows = Array.isArray(next) ? next : [];
    originIndex.clear();
    rows.forEach((r, i) => originIndex.set(r, i));
    redraw();
  };
  /** 筛选条件变化时同步空态，避免“无匹配结果”仍显示“尚未分配任务”。 */
  wrap.setEmpty = next => { empty = next; redraw(); };
  wrap.getRows = () => rows;
  wrap.setSort = (name, dir) => {
    const ci = columns.findIndex(c => c.key === name || c.sortName === name);
    if (ci < 0) return;
    /* step:1 不能少：预设排序视作"已经按默认方向排过一次"，
       否则首次点表头会直接落到第三态"取消排序"。 */
    order = { col: ci, dir: dir === 'asc' ? 1 : -1, step: 1 };
    redraw();
  };
  wrap.getSort = () => (order ? { name: columns[order.col].key ?? columns[order.col].sortName ?? null, dir: order.dir === 1 ? 'asc' : 'desc' } : null);
  return wrap;
}

/**
 * 卡片。第三个参数既接受 `{actions, sub, tight}`，也接受一个裸节点——
 * 裸节点按 `sub` 处理。原先只认对象：调用方传节点时被解构成 undefined，
 * 整块提示（如"几个组没配评委""还有多少条待派发"）静默消失，界面看着一切正常。
 */
export function card(title, bodyNode, opts = {}) {
  const { actions, tight = false, sub } = (opts instanceof Node) ? { sub: opts } : (opts || {});
  return h('div', { class: 'card' },
    title ? h('div', { class: 'card-hd' }, h('h3', {}, title), sub ? h('span', { class: 'sub' }, sub) : null,
      h('span', { class: 'spacer' }), actions instanceof Node ? actions : null) : null,
    h('div', { class: `card-bd ${tight ? 'tight' : ''}` }, bodyNode));
}

export const stat = (k, v, d = '', cls = '') => h('div', { class: `stat ${cls}` }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), d ? h('div', { class: 'd' }, d) : null);
export const tag = (text, cls = '') => h('span', { class: `tag ${cls}` }, text);
export const pill = (text, cls = 'grey') => h('span', { class: `pill ${cls}` }, text);
export const note = (content, cls = '') => h('div', { class: `note ${cls}` }, content instanceof Node ? content : String(content));
export const bar = (pct, cls = '') => {
  const v = Math.max(0, Math.min(100, Number(pct) || 0));
  return h('div', { class: 'bar', role: 'progressbar', 'aria-valuenow': String(Math.round(v)), 'aria-valuemin': '0', 'aria-valuemax': '100', title: `${Math.round(v * 10) / 10}%` },
    h('i', { class: cls, style: { width: `${v}%` } }));
};
export const skeleton = (n = 3) => h('div', { class: 'grid' }, ...Array.from({ length: n }, () => h('div', { class: 'skel' })));

export const empty = (text = '暂无数据', hint = '') => h('div', { class: 'empty' }, h('div', { class: 'big' }, '—'), h('div', {}, text), hint ? h('div', { class: 'sub' }, hint) : null);

export function pager({ page, size, total, onPage }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return h('div', { class: 'pager', role: 'navigation', 'aria-label': '分页' },
    h('span', {}, `共 ${total} 条`), h('span', { class: 'spacer' }),
    h('button', { class: 'btn sm', disabled: page <= 1, 'aria-label': '上一页', onClick: () => onPage(page - 1) }, '上一页'),
    h('span', { class: 'nowrap' }, `${page} / ${pages}`),
    h('button', { class: 'btn sm', disabled: page >= pages, 'aria-label': '下一页', onClick: () => onPage(page + 1) }, '下一页'));
}

export function tabs(items, onChange, initial) {
  let cur = initial || items[0]?.key;
  const host = h('div', { class: 'tabs', role: 'tablist' });
  const body = h('div');
  const root = h('div', {}, host, body);
  /** 激活指定页签；keyboard=true 时重绘后把焦点移到新页签，维持"只留一个可 Tab 到达"的 roving tabindex */
  const activate = (key, keyboard) => {
    cur = key;
    draw();
    onChange(cur, body, root);
    if (keyboard) { const t = host.querySelector('.tab.on'); if (t) t.focus(); }
  };
  const draw = () => {
    clear(host);
    items.forEach(it => {
      const i = items.findIndex(x => x.key === it.key);
      host.append(h('div', {
        class: `tab ${cur === it.key ? 'on' : ''}`, role: 'tab', 'aria-selected': cur === it.key ? 'true' : 'false',
        tabindex: cur === it.key ? '0' : '-1',
        onClick: () => activate(it.key, false),
        /* 页签是这些功能区（矩阵/日志/材料等）的唯一入口：Enter/Space 激活，
           方向键与 Home/End 在页签间移动并立即激活，键盘用户不必先切到别的控件再绕回来。 */
        onKeydown: e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(it.key, false); return; }
          let j = -1;
          if (e.key === 'ArrowRight') j = (i + 1) % items.length;
          else if (e.key === 'ArrowLeft') j = (i - 1 + items.length) % items.length;
          else if (e.key === 'Home') j = 0;
          else if (e.key === 'End') j = items.length - 1;
          if (j < 0 || j === i) return;
          e.preventDefault();
          activate(items[j].key, true);
        },
      },
        it.label, it.count !== undefined ? h('span', { class: 'n' }, `(${it.count})`) : null));
    });
  };
  draw();
  // root 已就绪后再首渲染，并把自身作为第三参回传，避免调用方闭包引用尚未赋值的变量
  onChange(cur, body, root);
  return root;
}

/* ---------- 格式化 ---------- */
export const fmtDT = s => (s ? String(s).slice(0, 16) : '—');
export const fmtD = s => (s ? String(s).slice(0, 10) : '—');
/**
 * 数值显示：d 是小数位。
 * 旧写法 `toFixed(d).replace(/\.?0+$/, '')` 在 d=0 时会把整数本身的尾零也剥掉——
 * 满分 100 显示成「1 分」、序号 100 显示成「1」，是会被管理员当成真数据的错。
 * 所以只有存在小数点时才去尾零，且 d=0 一律原样输出。
 */
export const fmtN = (v, d = 2) => {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—';
  const s = Number(v).toFixed(d);
  return d > 0 ? s.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : s;
};
export const fmtSize = b => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : b > 1024 ? (b / 1024).toFixed(0) + ' KB' : (b || 0) + ' B');
export const pct = v => (v === null || v === undefined ? '—' : `${Math.round(v * 10) / 10}%`);
export const nowStamp = () => new Date().toLocaleString('zh-CN', { hour12: false });

export function debounce(fn, ms = 280) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

/** 状态色映射 */
export const PROJECT_CLS = { imported: 'grey', grouped: 'blue', reviewing: 'warn', done: 'ok', summarized: 'blue', locked: 'grey' };
export const TASK_CLS = { pending: 'grey', in_progress: 'warn', submitted: 'ok', needs_recheck: 'danger', resubmitted: 'ok', replaced: 'grey' };
export const CHANGE_CLS = { initial: 'grey', supplement: 'blue', substantive: 'danger' };

export { SVG };
