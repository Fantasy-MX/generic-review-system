/** 操作日志：关键操作全程留痕，可按届次/操作人/对象类型/动作检索并导出 */
import { api } from '../api.js';
import { h, card, table, tag, note, fmtDT, toast, toastErr, modal, pager, debounce, clear, put } from '../ui.js';
import { auditActionLabel, auditObjectLabel, roleLabel, isDepartmentAdmin, isSuperAdmin } from '../domain.js';

export const title = '操作日志';

const actionLabel = auditActionLabel;
const objectLabel = auditObjectLabel;

export async function render(ctx) {
  const wrap = h('div');
  const department = isDepartmentAdmin(ctx.store.user);
  const batches = (ctx.store.batches || []).filter(b => !department
    || (ctx.store.managed_batch_ids || []).map(String).includes(String(b.id)));
  /* 部门版没有“全部届次”：始终选定一个管辖届次；没有管辖届次时也不发送空范围查询。 */
  const initialBatch = department
    ? (batches.some(b => b.id === ctx.store.batchId) ? ctx.store.batchId : batches[0]?.id || '')
    : ctx.store.batchId || '';
  const q = { batch_id: initialBatch, actor_id: '', object_type: '', action: '', kw: '', from: '', to: '', page: 1, size: 50, sort: 'created_at', dir: 'desc' };
  const listHost = h('div');
  let requestGen = 0;

  let dict = { actions: [], object_types: [], actors: [] };
  try { dict = await api.get('/api/audit/actions'); }
  catch (e) { toastErr(e.message); }

  const actionEl = h('input', { type: 'search', placeholder: '动作关键字，如 assign' });
  actionEl.addEventListener('input', debounce(() => { q.action = actionEl.value.trim(); q.page = 1; refresh(); }, 320));
  const kwEl = h('input', { type: 'search', placeholder: '搜评审对象 / 专家 / 关键字' });
  kwEl.addEventListener('input', debounce(() => { q.kw = kwEl.value.trim(); q.page = 1; refresh(); }, 360));
  const batchEl = h('select', { onchange: e => { q.batch_id = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '', disabled: department }, department ? '请选择管辖届次' : '全部届次'),
    ...batches.map(b => h('option', { value: b.id, selected: b.id === q.batch_id }, `${b.year} · ${b.name}`)));
  const actorEl = h('select', { onchange: e => { q.actor_id = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部操作人'), ...(dict.actors || []).map(a => h('option', { value: a.id }, `${a.name}（${roleLabel(a.role)}）`)));
  const objEl = h('select', { onchange: e => { q.object_type = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部对象类型'), ...(dict.object_types || []).map(t => h('option', { value: t }, objectLabel(t))));
  const fromEl = h('input', { type: 'date', onchange: e => { q.from = e.target.value; q.page = 1; refresh(); } });
  /* q.to 只存纯日期，' 23:59:59' 由 buildQuery 在查询/导出时各补一次，
     免得输入时拼一遍、刷新时又拼一遍，而导出拿了没拼过的原值。 */
  const toEl = h('input', { type: 'date', onchange: e => { q.to = e.target.value; q.page = 1; refresh(); } });

  /** 快捷时间档：查日志的人几乎总是从"今天/这一周"开始，不该先让他自己算日期 */
  const dayStr = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const quick = (label, days, today = false) => h('button', {
    class: 'btn sm ghost', onclick: () => {
      const now = new Date();
      /* "今天"和"全部"以前都传 days=0，结果都查成了全部；今天要两端都落在当天，全部才是双空 */
      q.from = today ? dayStr(now) : (days === 0 ? '' : dayStr(new Date(now.getTime() - days * 86400000)));
      q.to = today ? dayStr(now) : '';
      fromEl.value = q.from; toEl.value = q.to; q.page = 1; refresh();
    },
  }, label);
  const quickRow = h('div', { class: 'btn-cluster quick-range' },
    quick('今天', 0, true), quick('近 3 天', 2), quick('近 7 天', 6), quick('近 30 天', 29), quick('全部', 0));
  /** 动作分布由服务端按整个筛选条件统计（不是当前这一页），点一下即把该动作填进筛选 */
  const facetHost = h('div', { class: 'btn-cluster' });

  wrap.append(card(null, h('div', { class: 'col', style: { gap: '12px' } },
    h('div', { class: 'filter-grid' }, batchEl, actorEl, objEl, kwEl, actionEl),
    h('div', { class: 'row between' },
      h('div', { class: 'row' },
        h('span', { class: 'filter-dates' }, fromEl, h('span', {}, '至'), toEl),
        quickRow),
      h('div', { class: 'btn-cluster' },
        h('button', { class: 'btn', onclick: () => {
          q.batch_id = department ? batches[0]?.id || '' : ''; batchEl.value = q.batch_id; q.actor_id = actorEl.value = ''; q.object_type = objEl.value = ''; q.action = actionEl.value = ''; q.kw = kwEl.value = '';
          q.from = fromEl.value = ''; q.to = toEl.value = ''; q.page = 1; refresh();
        } }, '重置条件'),
        h('button', { class: 'btn primary sm', onclick: () => exportAudit() }, '导出操作日志'))),
    /* 摘要条：这批筛选结果一共做了什么、跨了多长时间；点一个动作就等于按它筛 */
    h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } }, facetHost))));
  wrap.append(listHost);
  refresh();
  return wrap;

  function paintFacet(f) {
    clear(facetHost);
    const acts = (f?.actions || []).slice(0, 6);
    if (!acts.length) { facetHost.append(h('span', { class: 'sub' }, '当前筛选条件下暂无留痕')); return; }
    const span = f.first_at && f.last_at && f.first_at !== f.last_at ? `${fmtDT(f.first_at)} — ${fmtDT(f.last_at)}` : '';
    /* 同上：数组不是 Node，原生 append 会把它 String() 成 [object HTMLSpanElement],… 印到界面上 */
    put(facetHost, h('span', { class: 'sub' }, '这批记录都在做什么：'),
      ...acts.map(a => h('button', { class: 'btn sm ghost', title: `只看 ${a.action}`,
        onclick: () => { actionEl.value = a.action; q.action = a.action; q.page = 1; refresh(); } },
        `${actionLabel(a.action)} ${a.count}`)),
      span ? h('span', { class: 'sub' }, `时间跨度 ${span}`) : null);
  }

  /** 刷新与导出共用一份筛选：结束时刻在这里补一次，两处口径一致 */
  function buildQuery() {
    const query = { batch_id: q.batch_id, actor_id: q.actor_id, object_type: q.object_type, action: q.action, kw: q.kw || undefined };
    if (department && !q.batch_id) return { actor_id: q.actor_id, object_type: q.object_type, action: q.action, kw: q.kw || undefined };
    if (q.from) query.from = q.from;
    if (q.to) query.to = `${q.to} 23:59:59`;
    return query;
  }

  async function refresh() {
    const gen = ++requestGen;
    const query = { ...buildQuery(), page: q.page, size: q.size, sort: q.sort, dir: q.dir };
    if (department && !q.batch_id) {
      listHost.replaceChildren(card('操作记录', h('div', {}, note('当前账号尚未被分配管辖届次，请联系超级管理员设置。', 'warn'))));
      clear(facetHost).append(h('span', { class: 'sub' }, '暂无管辖届次'));
      return;
    }
    listHost.replaceChildren(card('操作记录', h('div', { class: 'skel' })));
    try {
      const d = await api.get('/api/audit', query);
      if (gen !== requestGen) return;
      const rows = d.logs || [];
      paintFacet(d.facets);
      listHost.replaceChildren(card(`操作记录（共 ${d.total} 条）`, table({
        compact: true, rows, rowKey: 'id', sortable: true, sortKey: q.sort, sortDir: q.dir,
        onSort: ({ key, dir }) => {
          q.sort = dir ? (key || 'created_at') : 'created_at';
          q.dir = dir || 'desc';
          q.page = 1;
          refresh();
        },
        empty: q.batch_id
          ? '当前届次暂无留痕记录'
          : department ? '当前管辖范围暂无留痕记录'
          : '没有符合条件的操作记录',
        columns: [
          { title: '时间', nowrap: true, sortName: 'created_at', render: r => fmtDT(r.created_at) },
          { title: '操作人', nowrap: true, sortName: 'actor', render: r => h('div', { class: 'row', style: { gap: '4px' } },
            r.actor_name || (r.actor_role === 'system' ? '系统' : '—'),
            tag(roleLabel(r.actor_role) || '未知角色', r.actor_role === 'system' ? 'grey' : 'blue')) },
          /* 一句话摘要排在最前：管理员顺着读就知道发生了什么，不用自己拼 detail 的键值对。
             服务端没给摘要（老数据/未登记的 detail 结构）时退回原来的键值写法，绝不空着。 */
          { title: '做了什么', sortName: 'action', render: r => h('div', {}, h('span', {}, r.summary || brief(r.detail) || actionLabel(r.action)),
            h('div', { class: 'sub mono' }, r.action)) },
          { title: '对象类型', nowrap: true, sortName: 'object_type', render: r => objectLabel(r.object_type) },
          { title: '对象', sortName: 'object_label', render: r => r.object_label || (r.object_id ? String(r.object_id).slice(0, 8) : '—') },
          { title: '', render: r => h('div', { class: 'ops' }, h('button', { class: 'btn sm ghost', onclick: () => showDetail(r) }, '查看')) },
        ],
        onRow: r => showDetail(r),
      }), { sub: `第 ${d.page} 页 · 每页 ${d.size} 条 · 当前筛选命中 ${d.total} 条` }),
      pager({ page: d.page, size: d.size, total: d.total, onPage: p => { q.page = p; refresh(); } }));
    } catch (e) {
      if (gen !== requestGen) return;
      const retry = h('button', { class: 'btn sm', onclick: () => refresh() }, '按当前条件重试');
      listHost.replaceChildren(card('操作记录', h('div', {},
        note(`日志查询失败：${e.message}`, 'danger'),
        h('div', { class: 'sub mt4' }, `筛选条件已保留：${filterText(query)}`), retry)));
      toastErr(e.message);
    }
  }

  function filterText(query) {
    const bits = [];
    if (query.batch_id) bits.push(`届次：${batchName(query.batch_id)}`);
    if (query.actor_id) bits.push(`操作人：${actorEl.selectedOptions[0]?.textContent || query.actor_id}`);
    if (query.object_type) bits.push(`对象：${objectLabel(query.object_type)}`);
    if (query.action) bits.push(`动作：${query.action}`);
    if (query.from) bits.push(`起始：${query.from}`);
    if (query.to) bits.push(`结束：${q.to}`);
    bits.push(`第 ${query.page} 页`);
    return bits.join('；');
  }

  function brief(detail) {
    if (!detail || typeof detail !== 'object') return '';
    const keys = Object.keys(detail);
    if (!keys.length) return '';
    const parts = keys.slice(0, 4).map(k => {
      const v = detail[k];
      const s = Array.isArray(v) ? `[${v.length} 项]` : typeof v === 'object' && v !== null ? '{…}' : String(v);
      return `${k}=${s.length > 28 ? s.slice(0, 28) + '…' : s}`;
    });
    return parts.join(' · ') + (keys.length > 4 ? ` 等 ${keys.length} 项` : '');
  }

  function showDetail(r) {
    const json = JSON.stringify(r.detail ?? {}, null, 2);
    const m = modal({ title: `${actionLabel(r.action)} · ${fmtDT(r.created_at)}`, size: 'wide',
      body: h('div', {},
        h('div', { class: 'kv', style: { marginBottom: '12px' } },
          h('span', { class: 'k' }, '操作人'), h('span', {}, `${r.actor_name || '系统'}（${roleLabel(r.actor_role) || '—'}）`),
          h('span', { class: 'k' }, '动作代码'), h('span', { class: 'mono' }, r.action),
          h('span', { class: 'k' }, '对象'), h('span', {}, `${objectLabel(r.object_type)} · ${r.object_label || r.object_id || '—'}`),
          h('span', { class: 'k' }, '对象 ID'), h('span', { class: 'mono' }, r.object_id || '—'),
          h('span', { class: 'k' }, '届次'), h('span', { class: 'mono' }, batchName(r.batch_id)),
          h('span', { class: 'k' }, '来源 IP'), h('span', { class: 'mono' }, r.ip || '—'),
          h('span', { class: 'k' }, '记录 ID'), h('span', { class: 'mono' }, r.id)),
        h('pre', { style: { margin: '0', padding: '12px', background: 'var(--muted-bg)', border: '1px solid var(--line)', borderRadius: '6px', fontSize: 'var(--fs-m)', lineHeight: '1.7', whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, json)),
      footer: h('div', { class: 'row between' },
        r.object_id ? h('button', { class: 'btn', onclick: () => openTrace(r, m) }, '查看该对象全部轨迹') : h('span', {}),
        h('div', { class: 'row' },
          r.object_type === 'project' && r.object_id ? h('button', { class: 'btn', onclick: () => ctx.go('projects', { id: r.object_id }) }, '打开评审对象') : null,
          r.object_type === 'account' && r.object_id && isSuperAdmin(ctx.store.user) ? h('button', { class: 'btn', onclick: () => ctx.go('experts') }, '打开专家管理') : null,
          r.object_type === 'account' && r.object_id && isSuperAdmin(ctx.store.user) ? h('button', { class: 'btn', onclick: () => ctx.go('admins') }, '打开管理员与权限') : null,
          h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭'))) });
  }

  function batchName(id) {
    if (!id) return department ? '未选择管辖届次' : '不限届次';
    const b = batches.find(x => x.id === id);
    return b ? `${b.year} · ${b.name}` : id;
  }

  async function openTrace(r, fromDlg) {
    const url = `/api/audit/trace/${encodeURIComponent(r.object_type)}/${encodeURIComponent(r.object_id)}`;
    const size = 200;
    let page = 0;
    let total = 0;
    const rows = [];                                   // 时间正序（与后端每页口径一致）
    try {
      const list = h('div', { class: 'timeline' });
      const head = note('');
      const more = h('button', { class: 'btn sm ghost mt4' }, '加载更早的留痕');
      const render = () => {
        list.replaceChildren(...rows.map(x => h('div', { class: 'ev' },
          h('div', {}, `${x.actor_name || '系统'} · ${actionLabel(x.action)}`),
          h('div', { class: 'sub' }, brief(x.detail_json ? safeParse(x.detail_json) : x.detail)),
          h('div', { class: 't' }, fmtDT(x.created_at)))));
        /* 计数取后端 total：留痕多于一次分页时，rows.length 只是当前页，会把"共 500 条"报成"共 200 条"。 */
        head.textContent = `共 ${total} 条，已显示 ${rows.length} 条`;
        more.style.display = rows.length < total ? '' : 'none';
      };
      const load = async ({ silent = false } = {}) => {
        more.disabled = true;
        try {
          const d = await api.get(url, { page: page + 1, size });
          /* 详情弹层可能已经被关掉（Esc/点遮罩），这时再弹一层轨迹窗口就成了幽灵弹层 */
          if (fromDlg && !fromDlg.el.isConnected) return;
          /* 页码只在拿到数据后推进：失败时若已 +1，下一次重试会跳过一页留痕。 */
          page += 1;
          total = Number(d.total || 0);
          rows.push(...(d.trace || []));
          /* 每页是"最近 N 条里按时间正序"，第二页整体更早；直接追加会让时间线出现
             「旧→新、更旧→新」两段交错。按时间（同秒按 id）统一排一次，追加后仍是全局正序。 */
          rows.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || ''))
            || String(a.id || '').localeCompare(String(b.id || '')));
        } catch (e) {
          if (silent) throw e;               // 首屏失败交给外层 try/catch 显示错误并 toast
          toastErr(e.message || '留痕加载失败');
        } finally {
          more.disabled = false;
          /* 弹层已关时不重绘：finally 里不能 return（会吞掉上面的异常） */
          if (!(fromDlg && !fromDlg.el.isConnected)) render();
        }
      };
      more.onclick = () => load();
      const exportBtn = h('button', { class: 'btn' }, '导出完整轨迹');
      exportBtn.onclick = async () => {
        /* 只导当前对象，不带页面上的其他筛选；管辖范围仍由服务端 scope 强制收口。 */
        exportBtn.disabled = true;
        const oldText = exportBtn.textContent;
        exportBtn.textContent = '生成中…';
        try {
          await api.download('/api/export/audit', {
            /* 超管的账号级轨迹可跨届次，不能拿当前行的 batch_id 把“完整轨迹”裁成一届；
               部门版则始终显式带届次，并由服务端 scope 再收口。 */
            batch_id: department ? (r.batch_id || q.batch_id || undefined) : undefined,
            object_type: r.object_type, object_id: r.object_id,
          });
          toast('完整轨迹已开始下载');
        } catch (e) { toastErr(e.message); }
        finally { exportBtn.disabled = false; exportBtn.textContent = oldText; }
      };
      const m = modal({ title: `对象轨迹：${objectLabel(r.object_type)} · ${r.object_label || String(r.object_id).slice(0, 10)}`, size: 'wide',
        body: h('div', {}, head, list, more),
        footer: h('div', { class: 'row between' }, exportBtn,
          h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭')) });
      await load({ silent: true });
      if (!rows.length) list.replaceChildren(h('div', { class: 'empty' }, '该对象暂无留痕记录'));
    } catch (e) { toastErr(e.message); }
  }

  function safeParse(s) { try { return JSON.parse(s); } catch { return {}; } }

  async function exportAudit() {
    /* 导出必须与屏幕上的筛选同一口径：另起一份只带届次/操作人/对象类型，
       会让"近 7 天 + 某动作"筛出的结果导出成全部日志。日期同样经 buildQuery 补结束时刻。 */
    const query = buildQuery();
    if (department && !q.batch_id) { toast('当前账号尚未被分配管辖届次，无法导出日志', 'warn'); return; }
    toast('已开始下载');
    try { await api.download('/api/export/audit', query); }
    catch (e) { toastErr(e.message); }
  }
}
