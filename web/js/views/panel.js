/** 分组与评委：① 建组并归组 → ② 指定本组固定评委 → ③ 派发本组任务（合并原「评审分组」与「专家分配」两页） */
import { api } from '../api.js';
import {
  h, clear, card, table, stat, tag, pill, note, modal, formModal, confirmBox, tabs,
  toast, toastOk, toastErr, empty, skeleton, fmtDT, fmtN, nowStamp, TASK_CLS, icon,
} from '../ui.js';
import { PROJ_LABEL, TASK_LABEL, assignLabel, taskIsRecallable, taskHasScore } from '../domain.js';
import { openReadinessModal } from '../readiness.js';
import { setLeaveGuard, clearLeaveGuard } from '../route.js';

export const title = '分组与评委';

const SQ = { pending: 'p', in_progress: 'i', submitted: 's', needs_recheck: 'r', resubmitted: 's' };
const MARK = { pending: '', in_progress: '进', submitted: '✓', needs_recheck: '重', resubmitted: '✓' };
const SQ_BG = { p: '#fff', i: '#ffeccb', s: '#d8efe4', r: '#fde3e3' };
const SQ_BD = { p: 'var(--line-strong)', i: '#e9c98a', s: '#9ccdb4', r: '#eaa9a9' };
/** 旧深链 #/assign?tab=groups|matrix… 与 #/groups 落到本页对应标签，避免其它页面的跳转失效 */
const TAB_ALIAS = { groups: 'panel', panel: 'panel', step: 'panel', matrix: 'matrix', tasks: 'tasks', history: 'history', avoid: 'avoid' };

/* ---------- 辅助函数一律 function 声明（提升，避免 TDZ） ---------- */
function projTag(s) { return tag(PROJ_LABEL[s] || s || '—', s === 'grouped' ? 'blue' : s === 'reviewing' ? 'warn' : s === 'done' ? 'ok' : 'grey'); }
function shortOrg(s) { return String(s || '—').replace(/(大学|学院|研究所|中心|教务处)$/, '') || '—'; }
function titleOf(mx, id) { return (mx && mx.projects || []).find(p => p.id === id)?.title || id; }
function nameOf(mx, id) { return (mx && mx.experts || []).find(e => e.id === id)?.name || id; }
function methodOf(state, key) { return (state.methods || {})[key] || assignLabel(key) || '—'; }
/**
 * 一项评审对象现在有多少人正在评、其中几位已经交了分数。
 * 数据直接取本页已经加载好的分配矩阵（项目 × 专家 × 任务状态），不为一个提示再发一次请求；
 * 分类（可收回 / 已带分数）来自服务端字典，与闸门判定同一份。
 */
function loadOf(state, pid) {
  const cells = Object.values((state.mx && state.mx.matrix && state.mx.matrix[pid]) || {});
  const scored = cells.filter(taskHasScore).length;
  return { active: cells.length, scored, unscored: cells.length - scored };
}
/** 当前名单内的已派任务与差额；名单外任务仍生效，但不能算作当前评委已经派满。 */
const panelTaskCount = g => Number(g.panel_task_count ?? Math.max(0, Number(g.task_count || 0) - Number(g.off_panel || 0)));
const panelGap = g => Math.max(0, Number(g.tasks_expected || 0) - panelTaskCount(g));
function parseCodes(raw) {
  if (Array.isArray(raw)) return raw;
  try { const v = JSON.parse(String(raw || '[]')); return Array.isArray(v) ? v : []; } catch { return []; }
}
/** 名单表里的自由文本统一两行截断，全文进 title（与专家名单同一条规则） */
function clamp2(text, fallback = '—') {
  const s = String(text ?? '').trim();
  return s ? h('div', { class: 'clamp-2', title: s }, s) : fallback;
}
function sum(arr, f) { return arr.reduce((a, x) => a + f(x), 0); }
function legend(cls, text) {
  return h('span', { class: 'row' },
    h('span', { style: { display: 'inline-block', width: '14px', height: '14px', borderRadius: '3px', border: `1px solid ${SQ_BD[cls]}`, background: SQ_BG[cls] } }, ''),
    text);
}
/** /api/assign/groups-overview 给名单与派发量，/api/groups 给上下限校验结论与已解析类别 */
function mergeGroup(g, m) {
  const codes = parseCodes(g.category_codes);
  return {
    ...g,
    panel: g.panel || [],
    category_codes: codes.length ? codes : parseCodes(m && m.category_codes),
    project_count: Number(g.project_count) || 0,
    panel_count: Number(g.panel_count) || 0,
    expert_count: m ? m.expert_count : 0,
    ok: m ? m.ok : true,
  };
}
function pickedGroup(state) {
  return state.groups.find(x => x.id === state.selected) || state.groups[0] || null;
}

export async function render(ctx, params = {}) {
  const wrap = h('div');
  if (!ctx.store.batchId) { wrap.append(note('尚无届次', 'warn')); return wrap; }
  const batchId = ctx.store.batchId;
  const state = {
    groups: [], mx: null, tasks: [], methods: {}, cats: [], unassigned: [], batchWin: null,
    selected: params.group_id || '', tab: TAB_ALIAS[params.tab] || 'panel',
    lastSync: null, projCache: {}, projGen: 0, dirty: false,
  };
  const host = h('div');
  wrap.append(host);
  const leaveGuard = async () => {
    if (!wrap.isConnected) { clearLeaveGuard(leaveGuard); return true; }
    if (!state.dirty) return true;
    return confirmBox({ title: '还有未保存的组内序号', okText: '仍要离开（丢弃未保存）', danger: true,
      message: '组内序号修改尚未保存，离开或切换评审组后会丢失。',
      detail: '建议先点「保存组内序号」，再离开或切换。' });
  };
  setLeaveGuard(leaveGuard);
  host.addEventListener('click', e => {
    const tab = e.target.closest?.('.tab');
    const group = e.target.closest?.('.mat-group');
    if ((!tab && !group) || e.target.closest?.('button,input,select,textarea')) return;
    if (!state.dirty) return;
    e.preventDefault(); e.stopImmediatePropagation();
    confirmBox({ title: '丢弃未保存的组内序号？', okText: '丢弃并继续', danger: true,
      message: '当前组内序号修改尚未保存，继续操作会丢失这些修改。' }).then(go => {
      if (!go) return;
      state.dirty = false;
      (tab || group).click();
    });
  }, true);
  let reloadGen = 0;                              // 连点刷新/保存后回调会并发，只让最后一次写共享状态与 DOM
  let fillGen = 0;                                // 页签填充代次：快速切页签时，旧页签的慢响应不能再写回同一个 body
  /* 不能在挂载前 await：app.js 是先拿到节点再 append 进 DOM，若在这里等数据，
     首次加载期间 host.isConnected 恒为 false，reload 里的连接守卫会把整页拦成永久骨架屏。
     先返回节点挂上去，数据回来后各守卫自然放行（与 grid/batches 等视图同一惯例）。 */
  reload();
  return wrap;

  async function reload(hint) {
    const gen = ++reloadGen;
    clear(host).append(skeleton(3));
    try {
      const [ov, gr, mx, tk, un, cd] = await Promise.all([
        api.get('/api/assign/groups-overview', { batch_id: batchId }),
        api.get('/api/groups', { batch_id: batchId }),
        api.get('/api/assign/matrix', { batch_id: batchId }),
        api.get('/api/assign/tasks', { batch_id: batchId }),
        api.get('/api/groups/unassigned', { batch_id: batchId }),
        api.get('/api/batches/categories'),
      ]);
      /* 页面可能已经卸载，或期间又发起了新 reload：这一批响应一律丢弃 */
      if (gen !== reloadGen || !host.isConnected) return;
      const meta = {};
      (gr.groups || []).forEach(x => { meta[x.id] = x; });
      state.groups = (ov.groups || []).map(x => mergeGroup(x, meta[x.id]));
      state.batchWin = gr.batch || null;      // 届次窗口：编辑弹层显示"留空沿用"的当前值
      state.mx = mx;
      state.tasks = tk.tasks || [];
      state.methods = tk.methods || {};
      state.unassigned = un.projects || [];
      state.cats = cd.categories || [];
      state.projCache = {};
      state.projGen += 1;   // 作废在途的组内取数，防止旧响应写回缓存
    } catch (e) {
      if (gen !== reloadGen || !host.isConnected) return;
      clear(host).append(note(`分组数据加载失败：${e.message}`, 'danger'));
      toastErr(e.message);
      return;
    }
    const fill = async (key, box) => {
      const my = ++fillGen;
      state.tab = key;
      clear(box).append(skeleton(2));
      try {
        const node = key === 'panel' ? panelTab(ctx, batchId, state, reload)
          : key === 'matrix' ? matrixTab(ctx, batchId, state, reload)
            : key === 'tasks' ? tasksTab(ctx, batchId, state, reload)
              : key === 'history' ? await historyTab(batchId, state)
                : await avoidTab(batchId, state);
        /* N-16：await 之后若页面已重载（reloadGen 已作废本次），旧数据不能再写回新界面。
           只按代次守卫——不查 box.isConnected：tabs() 构造时就在未挂载状态下调 fill，
           内容要随节点一起挂载，此时"未连接"是正常路径而不是要拦的场面。 */
        if (gen !== reloadGen || my !== fillGen) return;
        clear(box).append(node);
      } catch (e) { if (gen === reloadGen && my === fillGen) { clear(box).append(note(`加载失败：${e.message}`, 'danger')); } toastErr(e.message); }
    };
    clear(host).append(tabs([
      { key: 'panel', label: '建组 · 评委 · 派发', count: state.groups.length },
      { key: 'matrix', label: '分配矩阵', count: state.mx.projects.length },
      { key: 'tasks', label: '评审任务', count: state.tasks.length },
      { key: 'history', label: '替换历史' },
      { key: 'avoid', label: '回避留痕' },
    ], fill, state.tab));
    if (hint) toastOk(hint);
  }
}

/* ================= 标签一：三步工作流 ================= */
function panelTab(ctx, batchId, state, reload) {
  const host = h('div');
  const body = h('div');
  host.append(body);
  draw();
  return host;

  function draw() {
    clear(body);
    const gs = state.groups;
    if (!gs.length) {
      body.append(empty('本届次还没有评审组'),
        h('div', { class: 'row mt4' }, h('button', { class: 'btn primary', onclick: () => editGroup(ctx, null, state, reload, state.cats) }, '新建评审组')));
      return;
    }
    if (!gs.some(g => g.id === state.selected)) state.selected = gs[0].id;
    const g = pickedGroup(state);
    const expected = sum(gs, x => Number(x.tasks_expected) || 0);
    const dispatched = sum(gs, panelTaskCount);
    const gaps = sum(gs, panelGap);
    const notReady = gs.filter(x => !x.ready);

    body.append(h('div', { class: 'grid c4' },
      stat('评审组', gs.length, notReady.length ? `${notReady.length} 组尚未指定评委` : '每组均已指定评委', notReady.length ? 'warn' : 'ok'),
      stat('应派任务', expected, '组内评审对象 × 固定评委'),
      stat('已派任务', dispatched, `${expected ? Math.round(dispatched / Math.max(1, expected) * 100) : 0}% 已派发`, gaps ? 'warn' : 'ok'),
      stat('待派发差额', gaps, gaps ? '待派发' : '全部已派发', gaps ? 'warn' : 'ok')));

    body.append(h('div', { class: 'row pbar' },
      h('button', { class: 'btn sm', onclick: () => editGroup(ctx, null, state, reload, state.cats) }, '新建评审组'),
      h('button', { class: 'btn sm primary', onclick: () => syncAll(ctx, batchId, state, reload) }, '一键派发全部组'),
      h('button', { class: 'btn sm', onclick: () => openReadinessModal(ctx) }, '派发前校验'),
      h('button', { class: 'btn sm', onclick: () => openPanelImport(ctx, batchId, () => reload('批量导入已完成')) }, '批量导入'),
      h('span', { class: 'pbar-alt' },
        h('button', { class: 'btn sm ghost', onclick: () => api.download('/api/groups/panel-template').catch(e => toastErr(e.message)) }, '下载导入模板'),
        h('button', { class: 'btn sm ghost', onclick: () => reload('数据已刷新') }, '刷新')),
      h('span', { class: 'spacer', style: { flex: '1' } }),
      gaps ? pill(`合计差额 ${gaps} 条`, 'warn') : pill('派发完整', 'ok')));

    if (notReady.length) {
      body.append(note(h('div', {}, h('b', {}, `${notReady.length} 个评审组还没有指定固定评委`),
        h('ul', {}, ...notReady.slice(0, 8).map(x => h('li', {}, `${x.name}：当前 ${x.panel_count} 位评委，本组 ${x.project_count} 项评审对象无人可派`)))), 'warn'));
    }

    /* 选中的组一旦下发过任务，①②③的改动就不再是"随便调"：把代价直接写在操作区上方。
       数字来自 /api/assign/groups-overview（服务端一条 SQL 数出来），界面不自己拼状态名。 */
    if (g.dispatched) {
      const uns = Math.max(0, Number(g.task_count || 0) - Number(g.task_scored || 0));
      const bits = [];
      if (uns) bits.push(`${uns} 条尚未提交评分——撤回未分组、跨组调剂、改名单都会先收回它们`);
      if (g.has_scores) bits.push(`${g.task_scored} 条已有分数（含需重评的旧分）——这些评审对象不允许撤回或换组，只能逐条「替换评委」（原分留档）`);
      body.append(note(h('div', {}, h('b', {}, `本组已下发 ${g.task_count} 条任务，改动分组受限：`), h('div', {}, bits.join('；') || '任务全部已提交评分'),
        Number(g.off_panel) ? h('div', { class: 'err-text' }, `另有 ${g.off_panel} 条任务落在名单外评委手上（改过名单还没派发）：下次派发会全部收回，其中已提交评分的转为「不计入」并留痕可查`) : null),
        g.has_scores ? 'warn' : ''));
    }

    /* ---------- ① 建组并归组 ---------- */
    /* 组顺序：gs 已经是服务端按 review_group.ordinal 排好的顺序（判据见 services/group-order.mjs）。
       拖动卡片或点 ↑↓ 都只提交"本届次全部组的新顺序"，由服务端一次重编 1..N——
       不给局部提交留口子，是因为漏提交的那几组会被随机挤到后面（与组内排序同一条口径）。 */
    const moveGroup = async (from, to) => {
      if (from === to || from < 0 || to < 0 || from >= gs.length || to >= gs.length) return;
      const ids = gs.map(x => x.id);
      const [one] = ids.splice(from, 1);
      ids.splice(to, 0, one);
      try {
        await api.put('/api/groups/order', { batch_id: batchId, group_ids: ids });
        toastOk(`「${gs[from].name}」已排到第 ${to + 1} 组`);
      } catch (e) { toastErr(e.message); }
      await reload();
    };
    let dragFrom = -1;
    const list = h('div', { class: 'mat-list', style: { maxHeight: 'none' } });
    gs.forEach((x, i) => {
      const card = h('div', {
        class: 'mat mat-group' + (x.id === g.id ? ' on' : ''), style: { display: 'block', padding: '11px 13px' },
        draggable: 'true',
        'aria-label': `评审组 ${x.name}，第 ${i + 1} 组，可拖动调整顺序`,
        onclick: () => { state.selected = x.id; draw(); },
        ondragstart: e => { dragFrom = i; card.classList.add('mat--drag'); e.dataTransfer.effectAllowed = 'move'; },
        ondragend: () => { dragFrom = -1; card.classList.remove('mat--drag'); [...list.children].forEach(c => c.classList.remove('mat--drop')); },
        ondragover: e => { if (dragFrom < 0) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; card.classList.add('mat--drop'); },
        ondragleave: () => card.classList.remove('mat--drop'),
        ondrop: e => { e.preventDefault(); card.classList.remove('mat--drop'); if (dragFrom < 0 || dragFrom === i) return; moveGroup(dragFrom, i); },
      },
      h('div', { class: 'row between' },
        h('div', { class: 'row' }, h('span', { class: 'sub', title: '拖动这张卡片即可调整各组先后（建错顺序不用改库）' }, `第 ${i + 1} 组`),
          h('b', {}, x.name),
          x.ready ? pill('已配评委', 'ok') : pill('尚未配评委', 'warn'),
          x.ok === false ? pill('评审对象数需调整', 'warn') : null),
        h('div', { class: 'ops', onclick: e => e.stopPropagation() },
          h('button', { class: 'btn sm ghost', title: '上移一组', 'aria-label': '上移一组', disabled: i <= 0, onclick: () => moveGroup(i, i - 1) }, icon('arrowUp', 16)),
          h('button', { class: 'btn sm ghost', title: '下移一组', 'aria-label': '下移一组', disabled: i >= gs.length - 1, onclick: () => moveGroup(i, i + 1) }, icon('arrowDown', 16)),
          h('button', { class: 'btn sm', onclick: () => editGroup(ctx, x, state, reload, state.cats) }, '编辑'),
          h('button', { class: 'btn sm ghost', onclick: () => validateGroup(x) }, '校验'),
          h('button', { class: 'btn sm danger', onclick: () => removeGroup(x, reload) }, '删除'))),
      h('div', { class: 'row', style: { marginTop: '6px', gap: '14px' } },
        h('span', { class: 'sub' }, `方向：${x.discipline || '未指定'}`),
        h('span', { class: 'sub' }, `评审对象 ${x.project_count} / 限 ${x.min_projects}~${x.max_projects}`),
        h('span', { class: 'sub' }, `固定评委 ${x.panel_count} 人`),
        h('span', { class: 'sub' }, `应派 ${x.tasks_expected} · 已派 ${panelTaskCount(x)}${Number(x.off_panel) ? ` · 名单外 ${x.off_panel}` : ''}`),
        /* 建组时会把届次时间抄一份落库，所以"组上有值"不等于"单独设置过"：
           两端都与届次一致就如实写"跟随届次"，只有真正改过（或清空后改）才标"本组单独设置"。 */
        (() => {
          const bw = state.batchWin || {};
          const sameAsBatch = (!x.review_start || x.review_start === bw.review_start)
            && (!x.review_end || x.review_end === bw.review_end);
          const mark = sameAsBatch ? '（跟随届次）' : '（本组单独设置）';
          return h('span', { class: 'sub', title: sameAsBatch ? '与届次评审时间一致' : '本组单独设置的时间' },
            `评审 ${(x.review_start || bw.review_start || '—')} ~ ${(x.review_end || bw.review_end || '—')}${mark}`);
        })(),
        ...parseCodes(x.category_codes).slice(0, 6).map(c => tag(c, 'plain'))));
      list.append(card);
    });
    const unBox = h('div', { class: 'proj-list' });
    const gBox = h('div', { class: 'proj-list proj-list-wide' });
    drawUnassigned(batchId, g, state, unBox, reload);
    drawGroupProjects(batchId, g, state, gBox, reload);
    body.append(card('① 建组并归组', h('div', {},
      list,
      h('div', { class: 'sub', style: { margin: '10px 0 2px' } }, `当前选中「${g.name}」`),
      h('div', { class: 'split proj-lists' },
        h('div', {}, h('h4', { style: { margin: '0 0 6px' } }, `未分组评审对象（${state.unassigned.length}）`), unBox),
        h('div', {}, h('h4', { style: { margin: '0 0 6px' } }, `组内评审对象（${g.project_count}）`), gBox)))));

    /* ---------- ② 指定本组固定评委 ---------- */
    const panel = g.panel || [];
    body.append(card('② 指定本组固定评委', h('div', {},
      h('div', { class: 'row pbar-tight' },
        h('b', {}, `${g.panel_count} 人`),
        g.panel_count ? pill('已配评委', 'ok') : pill('尚未设定名单', 'grey'),
        h('span', { class: 'spacer', style: { flex: '1' } }),
        h('button', { class: 'btn sm primary', onclick: () => panelEditor(ctx, g, state, reload) }, '设置本组评委')),
      panel.length ? table({
        compact: true,
        className: 'judge-tbl',
        columns: [
          { title: '评委', width: '92px', render: p => p.name },
          { title: '登录账号', width: '110px', mono: true, nowrap: true, render: p => p.login_name || '—' },
          { title: '单位', width: '118px', render: p => clamp2(p.org_name) },
          { title: '学科方向', width: '180px', render: p => clamp2(p.discipline, '未填') },
          { title: '本组已派', width: '80px', align: 'right', mono: true, render: p => String(p.task_count ?? 0) },
          { title: '状态', width: '80px', align: 'center', render: p => (p.account_status === 'active' ? pill('启用', 'ok') : pill('已停用', 'danger')) },
        ], rows: panel, empty: '尚未设定名单',
      }) : empty('尚未设定本组固定评委名单'))));

    /* ---------- ③ 派发本组任务 ---------- */
    const resBox = h('div');
    body.append(card('③ 派发本组任务', h('div', {},
      h('div', { class: 'row pbar-tight' },
        h('span', { class: 'sub' }, `${g.project_count} 项 × ${g.panel_count} 人 = 应派 ${g.tasks_expected} 条`),
        h('span', { class: 'sub' }, `已派 ${panelTaskCount(g)} 条${Number(g.off_panel) ? `（另有 ${g.off_panel} 条名单外任务待收回）` : ''}`),
        panelGap(g) ? pill(`差额 ${panelGap(g)} 条`, 'warn') : pill('已派发完整', 'ok'),
        h('span', { class: 'spacer', style: { flex: '1' } }),
        h('button', { class: 'btn sm primary', onclick: () => syncGroup(ctx, g, state, reload) }, '派发本组任务'),
        h('button', { class: 'btn sm', onclick: () => groupDetail(g, state) }, '名单核对')),
      resBox)));
    if (state.lastSync && state.lastSync.gid === g.id) {
      resBox.append(h('h4', { style: { margin: '0 0 6px' } }, `派发结果 · ${state.lastSync.at}`),
        syncResultNode(state.lastSync.r, state));
    }
  }
}

/* ---------- 未分组评审对象 → 分入所选组 ---------- */
/** 类别格：编码 + 名称，字号由 fitTable() 按可用宽度自适应（12~14px）压成一行，全文放 title 里 */
function catCell(p) {
  if (!p.category_code) return '—';
  const text = `${p.category_code} ${p.category_name || ''}`.trim();
  return h('span', { class: 'proj-cat', title: text }, text);
}

/* ---------- 评审对象表文字自适应 ----------
 * 名称与类别列都承载中文长文本，而可用宽度随窗口与侧栏伸缩。这里按"实际可用宽度"测量：
 * 短文本停在最大字号（名称 16px / 类别 15px，比表格基准略大以填满空余），放不下才逐档缩到能容纳的行数
 * （名称最多 2 行、类别强制 1 行），下限均为 15px；装不下由表格横向滚动兜底。只在本页两张表上启用，不改共享 table() 组件。
 */
const FIT_NAME = { min: 15, lines: 2 };
const FIT_CAT = { min: 15, lines: 1 };
/* 先按字数给一档上限（短文本更大），再由 fitSpan 按实际宽度往下收：
   名称 16 / 15.5 / 15px，类别保持 15px。新增推荐单位、第一完成人后表格列更多，
   空间不足由表格横向滚动兜底，不再压缩到 15px 以下。 */
const nameMax = n => (n <= 16 ? 16 : n <= 24 ? 15.5 : 15);
const catMax = () => 15;
const lenOf = el => [...String(el.textContent || '')].length;

function fitSpan(el, { min, lines, max }) {
  let size = max;
  el.style.fontSize = size + 'px';
  const tooBig = () => (lines === 1
    ? el.scrollWidth > el.clientWidth + 1
    : el.scrollHeight > Math.ceil(size * 1.5) * lines + 1);
  while (size > min && tooBig()) {
    size = Math.max(min, Math.round((size - 0.5) * 10) / 10);
    el.style.fontSize = size + 'px';
  }
}

const isCompact = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(max-width: 1180px)').matches;

function fitTable(root) {
  if (!root || !root.querySelectorAll) return;
  const names = root.querySelectorAll('.proj-tbl .proj-name');
  const cats = root.querySelectorAll('.proj-tbl .proj-cat');
  /* 窄屏下两张表已切成卡片（不固定列宽），字号交回 CSS，避免按错宽度测量 */
  if (isCompact()) {
    names.forEach(el => { el.style.fontSize = ''; });
    cats.forEach(el => { el.style.fontSize = ''; });
    return;
  }
  names.forEach(el => fitSpan(el, { ...FIT_NAME, max: nameMax(lenOf(el)) }));
  cats.forEach(el => fitSpan(el, { ...FIT_CAT, max: catMax(lenOf(el)) }));
}

/* 宽度变化才重排（窗口缩放、侧栏收起）：高度变化由字号本身引起，跳过以免来回抖动 */
const fitObserved = new WeakSet();
const fitRO = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
  for (const e of entries) {
    const w = Math.round(e.contentRect.width);
    if (e.target.dataset.fitW === String(w)) continue;
    e.target.dataset.fitW = String(w);
    fitTable(e.target);
  }
}) : null;

/** 等这一帧的 DOM 都挂上之后再量（drawUnassigned 调用时卡片尚未入文档） */
function watchFit(root) {
  requestAnimationFrame(() => {
    fitTable(root);
    if (!fitRO) return;
    root.querySelectorAll('.proj-tbl').forEach(tb => {
      const wrap = tb.closest('.table-wrap') || tb;
      if (fitObserved.has(wrap)) return;
      fitObserved.add(wrap);
      fitRO.observe(wrap);
    });
  });
}

function drawUnassigned(batchId, g, state, box, reload) {
  void batchId;
  let picked = [];
  const assignBtn = h('button', { class: 'btn sm primary', disabled: true }, `分入「${g.name}」`);
  assignBtn.onclick = () => assignInto(g, state, picked, reload);
  box.append(table({
    compact: true, selectable: true, className: 'proj-tbl',
    onSelect: keys => { picked = keys; assignBtn.disabled = !keys.length; },
    columns: [
      { title: '原始序号', width: '76px', mono: true, render: p => fmtN(p.recommend_seq, 0) },
      { title: '评审对象名称', width: '280px', render: p => h('span', { class: 'proj-name', title: p.title }, p.title) },
      { title: '类别', width: '190px', render: p => catCell(p) },
      { title: '推荐单位', width: '150px', render: p => h('span', { class: 'proj-unit', title: p.recommend_unit || '' }, p.recommend_unit || '—') },
      { title: '第一完成人', width: '100px', render: p => h('span', { class: 'proj-first', title: p.first_member_name || '' }, p.first_member_name || '—') },
      { title: '状态', width: '76px', render: p => projTag(p.status) },
    ],
    rows: state.unassigned, empty: '全部评审对象均已分组',
  }), h('div', { class: 'row', style: { padding: '10px 14px' } }, assignBtn));
  watchFit(box);
}

/* ---------- 组内评审对象（含撤回未分组、跨组调剂、收回任务） ---------- */
function drawGroupProjects(batchId, g, state, box, reload) {
  box.append(skeleton(2));
  const render = ({ rows, total, complete }, preserved = null) => {
    const panelIds = new Set((g.panel || []).map(p => p.expert_id));
    let picked = [];
    const withdrawBtn = h('button', { class: 'btn sm danger', disabled: true }, '撤回未分组');
    withdrawBtn.onclick = () => withdrawProjects(g, state, picked, rows, reload);

    /* 组内序号改成"先改、后保存"：所有输入只改本地草稿，点「保存组内序号」才一次性提交。
       原先每次改一格就 PUT 一次并整页 reload()，既容易触发 400，也让页面反复闪烁。 */
    const draft = new Map(rows.map(r => [r.id, r.group_seq == null ? '' : String(r.group_seq)]));
    if (preserved?.draft) preserved.draft.forEach((v, id) => draft.set(id, v));
    const inputs = new Map();
    const hint = h('span', { class: 'sub' }, '');
    const saveBtn = h('button', { class: 'btn sm primary', disabled: !complete || !rows.length }, '保存组内序号');
    const resetBtn = h('button', { class: 'btn sm ghost', disabled: !complete || !rows.length }, '撤销修改');
    let dirty = !!preserved?.dirty;
    let revision = 0;                         // 本地草稿修订号：保存响应只销掉发送时的那一版
    let saving = false;
    const markDirty = () => {
      revision += 1;
      dirty = true;
      state.dirty = true;
      saveBtn.disabled = saving || !complete || !rows.length;
      hint.textContent = '有未保存的组内序号修改';
    };
    const resetDraft = () => {
      if (saving) return;
      revision += 1;
      rows.forEach(r => { draft.set(r.id, r.group_seq == null ? '' : String(r.group_seq)); });
      inputs.forEach((el, id) => { el.value = draft.get(id) ?? ''; });
      dirty = false;
      state.dirty = false;
      saveBtn.disabled = !complete || !rows.length;
      resetBtn.disabled = !complete || !rows.length;
      hint.textContent = complete ? '修改序号后点「保存组内序号」一次提交' : `本组共 ${total} 项，只加载到 ${rows.length} 项，排序已停用`;
    };
    /* ↑↓ 只交换两行的草稿序号，不提交、不重排 DOM；保存成功后按新序号重排一次 */
    const swapDraft = (i, j) => {
      const a = rows[i], b = rows[j];
      if (!a || !b) return;
      const va = draft.get(a.id), vb = draft.get(b.id);
      draft.set(a.id, vb); draft.set(b.id, va);
      if (inputs.get(a.id)) inputs.get(a.id).value = vb ?? '';
      if (inputs.get(b.id)) inputs.get(b.id).value = va ?? '';
      markDirty();
    };
    const saveOrder = async () => {
      if (saving) return;
      if (!complete) { toast('本组评审对象未全部加载，不能提交排序', 'warn'); return; }
      const problems = [];
      const bySeq = new Map();
      rows.forEach(r => {
        const raw = String(draft.get(r.id) ?? '').trim();
        if (!raw) { problems.push(`「${r.title}」未填写组内序号`); return; }
        const n = Number(raw);
        if (!Number.isInteger(n)) { problems.push(`「${r.title}」的序号「${raw}」不是整数`); return; }
        if (n < 1 || n > rows.length) { problems.push(`「${r.title}」的序号 ${n} 超出范围 1~${rows.length}`); return; }
        if (!bySeq.has(n)) bySeq.set(n, []);
        bySeq.get(n).push(r.title);
      });
      for (const [n, titles] of bySeq) {
        if (titles.length > 1) problems.push(`序号 ${n} 被重复使用：${titles.map(t => `「${t}」`).join('、')}`);
      }
      if (problems.length) {
        const m = modal({
          title: '组内序号不能保存', size: 'wide',
          body: h('div', {}, note('请先修正以下问题；本次没有提交任何修改。', 'warn'),
            h('ul', { style: { marginTop: '8px' } }, ...problems.map(x => h('li', {}, x)))),
          footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '知道了')),
        });
        return;
      }
      /* 发送快照与本地修订号都必须在前：在途继续输入时，旧响应不能按当前 draft 销账。 */
      const sentDraft = new Map(draft);
      const sentRevision = revision;
      const ids = [...rows].sort((a, b) => Number(sentDraft.get(a.id)) - Number(sentDraft.get(b.id))).map(r => r.id);
      saving = true;
      saveBtn.disabled = true; resetBtn.disabled = true; saveBtn.textContent = '保存中…';
      try {
        await api.put(`/api/groups/${g.id}/order`, { project_ids: ids });
        if (!box.isConnected) return;
        const editedDuringSave = revision !== sentRevision;
        const latestDraft = new Map(draft);
        rows.forEach(r => { r.group_seq = Number(sentDraft.get(r.id)); });
        rows.sort((a, b) => a.group_seq - b.group_seq);
        const data = { rows, total, complete };
        state.projCache[g.id] = data;
        toastOk(editedDuringSave ? `已保存发送时的 ${rows.length} 项组内序号；后续修改仍保留为未保存` : `已保存 ${rows.length} 项的组内序号`);
        /* 有途中新编辑就整表重绘，但把新 draft 与 dirty 一并接回，不能重置成刚发送的旧值。 */
        render(data, editedDuringSave ? { draft: latestDraft, dirty: true } : null);
        return;
      } catch (e) {
        toastErr(e.message);
      } finally {
        saving = false;
        saveBtn.disabled = !complete || !rows.length;
        resetBtn.disabled = !complete || !rows.length;
        saveBtn.textContent = '保存组内序号';
      }
    };
    saveBtn.onclick = saveOrder;
    resetBtn.onclick = resetDraft;

    clear(box).append(table({
      compact: true, selectable: true, className: 'proj-tbl', sortable: false,
      onSelect: keys => { picked = keys; withdrawBtn.disabled = !keys.length; withdrawBtn.textContent = keys.length ? `撤回所选 ${keys.length} 项` : '撤回未分组'; },
      columns: [
        { title: '组内序号', width: '152px', render: p => {
          const idx = rows.findIndex(x => x.id === p.id);
          const el = h('input', { type: 'number', min: 1, max: rows.length, value: draft.get(p.id) ?? '',
            title: '可连续修改多项，改完点「保存组内序号」一次提交', disabled: !complete,
            style: { width: '64px', minHeight: '32px', padding: '2px 6px', fontSize: 'var(--fs-m)' },
            oninput: e => { draft.set(p.id, e.target.value); markDirty(); } });
          inputs.set(p.id, el);
          return h('div', { class: 'row seq-row', onclick: e => e.stopPropagation() },
            el,
            h('button', { class: 'btn sm ghost seq-move', title: '与上一行交换序号', 'aria-label': '与上一行交换序号', disabled: !complete || idx <= 0, onclick: () => swapDraft(idx, idx - 1) }, icon('arrowUp', 15)),
            h('button', { class: 'btn sm ghost seq-move', title: '与下一行交换序号', 'aria-label': '与下一行交换序号', disabled: !complete || idx < 0 || idx >= rows.length - 1, onclick: () => swapDraft(idx, idx + 1) }, icon('arrowDown', 15)));
        } },
        /* 组内序号与原始序号并存：现场沟通时两个数都能对上号（原始序号只读） */
        { title: '原始序号', width: '76px', mono: true, render: p => fmtN(p.recommend_seq, 0) },
        { title: '评审对象名称', width: '280px', render: p => h('span', { class: 'proj-name', title: p.title }, p.title) },
        { title: '类别', width: '190px', render: p => catCell(p) },
        { title: '推荐单位', width: '150px', render: p => h('span', { class: 'proj-unit', title: p.recommend_unit || '' }, p.recommend_unit || '—') },
        { title: '第一完成人', width: '100px', render: p => h('span', { class: 'proj-first', title: p.first_member_name || '' }, p.first_member_name || '—') },
        { title: '已配评委', width: '72px', align: 'right', mono: true, render: p => `${p.expert_count}/${g.panel_count}` },
        { title: '已提交', width: '68px', align: 'right', mono: true, render: p => `${p.submitted_count}/${p.expert_count}` },
        { title: '下发情况', width: '112px', render: p => dispatchCell(state, p) },
        { title: '状态', width: '76px', render: p => projTag(p.status) },
        { title: '操作', width: '84px', render: p => h('div', { class: 'ops' },
          h('button', { class: 'btn sm', onclick: () => moveProject(g, p, state, reload) }, '跨组调剂')) },
      ],
      rows, empty: '该组暂无评审对象',
    }), h('div', { class: 'row', style: { padding: '10px 14px 0' }, },
      withdrawBtn, saveBtn, resetBtn,
      h('span', { class: 'sub' },
        `名单内评委 ${panelIds.size} 人${panelGap(g) ? `；尚有 ${panelGap(g)} 条任务未派发` : '；任务已派发完整'}。撤回未分组与跨组调剂一样受下发状态约束：没人打分可直接撤，已有分数不允许撤。`),
      h('span', { style: { flex: '1' } }), hint));
    if (preserved) {
      state.dirty = dirty;
      saveBtn.disabled = !complete || !rows.length;
      resetBtn.disabled = !complete || !rows.length;
      hint.textContent = dirty ? '有未保存的组内序号修改' : '修改序号后点「保存组内序号」一次提交';
    } else resetDraft();
    watchFit(box);
  };
  const cached = state.projCache[g.id];
  if (cached) { render(cached); return; }
  const gen = state.projGen;
  /* 组内排序服务端要求"整组一次提交"，所以必须把本组全部评审对象取全（接口单页上限 200）。
     取不全时禁用序号控件并如实说明，绝不让它默默提交后被 400 挡回。 */
  (async () => {
    const rows = [];
    let total = 0;
    try {
      const first = await api.get('/api/projects', { batch_id: batchId, group_id: g.id, size: 200, page: 1 });
      rows.push(...(first.projects || []));
      total = Number(first.total || 0);
      const pageCount = Math.min(50, Math.max(1, Math.ceil(total / 200)));
      const pages = new Map([[1, first.projects || []]]);
      let cursor = 2;
      /* 组内排序需要整组数据，但后续页不必串行等待；4 路并发兼顾首屏速度与服务器压力。 */
      await Promise.all(Array.from({ length: Math.min(4, pageCount - 1) }, async () => {
        for (;;) {
          const page = cursor++;
          if (page > pageCount) return;
          const d = await api.get('/api/projects', { batch_id: batchId, group_id: g.id, size: 200, page });
          pages.set(page, d.projects || []);
        }
      }));
      for (let page = 2; page <= pageCount; page++) rows.push(...(pages.get(page) || []));
      /* 分页之间行集会动：别的管理员撤回/调剂/改组内序号，同一行可能在两页里都出现、
         也可能一页里被挤掉。只按页码拼接就会既重复又缺行，而 complete 仍算成"取全了"，
         于是提交整组序号时被服务端 400 挡下（表现为"明明点得到却保存失败"）。
         这里按 id 去重，并对不上号的情况重取一次，仍不一致就如实标为未取全。 */
      const uniq = rows => { const seen = new Set(); return rows.filter(r => (seen.has(r.id) ? false : (seen.add(r.id), true))); };
      let merged = uniq(rows);
      if (merged.length !== total) {
        const again = await api.get('/api/projects', { batch_id: batchId, group_id: g.id, size: 200, page: 1 });
        total = Number(again.total || total);
        const pages2 = new Map([[1, again.projects || []]]);
        let cursor2 = 2;
        const pageCount2 = Math.min(50, Math.max(1, Math.ceil(total / 200)));
        await Promise.all(Array.from({ length: Math.min(4, pageCount2 - 1) }, async () => {
          for (;;) {
            const page = cursor2++;
            if (page > pageCount2) return;
            const d = await api.get('/api/projects', { batch_id: batchId, group_id: g.id, size: 200, page });
            pages2.set(page, d.projects || []);
          }
        }));
        const rows2 = [...(again.projects || [])];
        for (let page = 2; page <= pageCount2; page++) rows2.push(...(pages2.get(page) || []));
        merged = uniq(rows2);
      }
      /* reload 已作废本次取数，或这一格的宿主已被重绘：丢弃旧响应，不能写回缓存。 */
      if (gen !== state.projGen || !box.isConnected) return;
      const data = { rows: merged, total, complete: merged.length >= total };
      state.projCache[g.id] = data;       // 顺序直接用服务端返回序，前端不再二次排序（避免两套排序口径）
      render(data);
    } catch (e) {
      if (gen !== state.projGen || !box.isConnected) return;
      clear(box).append(note(`组内评审对象加载失败：${e.message}`, 'danger'));
    }
  })();
}

/** 一行的下发状态：未派发 / N 条待评（可收回）/ N 位已有分数（改动受限）。"已有分数"含需重评的旧分，与左列"已提交"（有效分）口径不同，故不写"已提交" */
function dispatchCell(state, p) {
  const ld = loadOf(state, p.id);
  if (!ld.active) return h('span', { class: 'sub' }, '尚未派发');
  const kids = [];
  if (ld.unscored) kids.push(pill(`${ld.unscored} 条待评`, 'warn'));
  if (ld.scored) kids.push(pill(`${ld.scored} 位已有分数`, 'danger'));
  return h('div', { class: 'row' }, ...kids);
}

/** 'YYYY-MM-DD HH:mm' → datetime-local 需要的 'YYYY-MM-DDTHH:mm'（空值原样返回） */
const toLocalInput = s => String(s || '').replace(' ', 'T').slice(0, 16);

/* ---------- 新建 / 编辑评审组 ---------- */
function editGroup(ctx, g, state, after, categories) {
  void state;
  const codes = g ? parseCodes(g.category_codes) : [];
  const picker = h('div', { class: 'row' }, ...(categories || []).map(c => h('label', { class: 'check' },
    h('input', { type: 'checkbox', value: c.code, checked: codes.includes(c.code) }), `${c.code} ${c.name}`)));
  const pickedCodes = () => [...picker.querySelectorAll('input:checked')].map(i => i.value);
  formModal({
    title: g ? `编辑评审组 · ${g.name}` : '新建评审组', size: 'wide',
    intro: g ? '' : '留空采用本届次默认上下限',
    fields: [
      { name: 'name', label: '评审组名称', value: g?.name || '', required: true, colspan: true },
      { name: 'discipline', label: '学科方向', value: g?.discipline || '', placeholder: '如：新工科与信息科技' },
      { name: 'min_projects', label: '评审对象数下限', type: 'number', value: g?.min_projects ?? '', min: 0 },
      { name: 'max_projects', label: '评审对象数上限', type: 'number', value: g?.max_projects ?? '', min: 0 },
      /* 本组评审窗口：新建时先继承届次（服务端照抄一份），要单独调整走"编辑"。
         datetime-local 要的是 'YYYY-MM-DDTHH:mm'，库里存的是空格形态，这里只做形态转换。 */
      ...(g ? [
        { name: 'review_start', label: '本组评审开始', type: 'datetime', value: toLocalInput(g.review_start || state.batchWin?.review_start),
          hint: '留空=沿用届次' },
        { name: 'review_end', label: '本组评审截止', type: 'datetime', value: toLocalInput(g.review_end || state.batchWin?.review_end),
          hint: '留空=沿用届次；晚于届次结束时会先提示，确认后把届次结束一并推后（其他组不变）' },
      ] : []),
      { name: 'codes', label: '覆盖类别', type: 'custom', node: picker, colspan: true, hint: '仅作备注，不勾选表示不限类别' },
    ],
    onSubmit: async v => {
      const num = x => (x === '' || x === null || x === undefined ? null : Number(x));
      const pair = (a, b, label) => {
        const mn = num(v[a]), mx = num(v[b]);
        if (mn === null && mx === null) return '';
        if (mn !== null && (!Number.isInteger(mn) || mn < 0)) return `${label}下限需为不小于 0 的整数`;
        if (mx !== null && (!Number.isInteger(mx) || mx < 1)) return `${label}上限需为正整数`;
        if (mn !== null && mx !== null && mn > mx) return `${label}下限 ${mn} 不能大于上限 ${mx}`;
        return '';
      };
      const bad = pair('min_projects', 'max_projects', '评审对象数');
      if (bad) throw new Error(bad);
      const body = { ...v, category_codes: pickedCodes() };
      delete body.codes;
      /* 时间字段留空 = 沿用届次（送空串，服务端归一成 null）。 */
      for (const k of ['review_start', 'review_end']) if (body[k] !== undefined) body[k] = String(body[k] || '').trim();
      try {
        if (g) { await api.patch(`/api/groups/${g.id}`, body); toastOk('评审组已更新'); }
        else { await api.post('/api/groups', { batch_id: ctx.store.batchId, ...body }); toastOk('评审组已建立'); }
        after && await after();
      } catch (e) {
        /* 本组结束晚于届次：服务端不会被"点过保存"当确认，这里把影响摊开问一句。
           确认后带 push_batch_end 重发，服务端把届次结束与本组一并推后（其他组一行不动）。 */
        if (e.status === 409 && e.code === 'GROUP_END_AFTER_BATCH') {
          const yes = await confirmBox({
            title: '本组结束时间晚于届次',
            message: e.message,
            detail: `届次结束：${e.extra?.batch_end || ''} → ${e.extra?.group_end || ''}；本组结束：${e.extra?.group_end || ''}；其他分组：保持不变`,
            okText: '确认并推后届次',
          });
          if (yes) {
            await api.patch(`/api/groups/${g.id}`, { ...body, push_batch_end: true });
            toastOk('已保存：届次结束时间已一并推后，其他分组不变');
            after && await after();
            return;
          }
          throw new Error('已取消：本组评审结束时间未保存（届次结束时间也没有变化）');
        }
        if (e.status === 409) modal({ title: '无法保存', body: note(e.message, 'warn') });
        toastErr(e.message);
        throw new Error(e.message);
      }
    },
  });
}

/**
 * 「建组·评委·派发」批量导入向导：选工作簿 → ①解析预览（只读）→ ②正式导入。
 * 预览有问题时②保持禁用，后端也会二次拒绝，确保管理员一定先看过结果再落库。
 */
import { openPanelImport } from '../flows/panel-import.js';

async function removeGroup(g, after) {
  if (!await confirmBox({ title: '删除评审组', danger: true, okText: '删除',
    message: `将删除评审组「${g.name}」。`,
    detail: '组内仍有评审对象、或仍有评委挂着生效任务时不能删除：先用「撤回未分组」/「跨组调剂」移出评审对象，再收回或替换任务，并清空本组评委名单。' })) return;
  try { await api.del(`/api/groups/${g.id}`); toastOk('评审组已删除'); after && await after(); }
  catch (e) { modal({ title: '不能删除', body: note(e.message, 'warn') }); toastErr(e.message); }
}

async function validateGroup(g) {
  try {
    const r = await api.post(`/api/groups/${g.id}/validate`);
    modal({ title: `校验结论 · ${g.name}`,
      body: (r.problems || []).length
        ? note(h('ul', {}, ...r.problems.map(p => h('li', {}, p))), 'warn')
        : note(`评审组「${r.name}」评审对象 ${r.projects} 项、固定评委 ${r.experts} 人，符合上下限要求。`, 'ok') });
  } catch (e) {
    const ps = (e.extra && e.extra.problems) || [];
    modal({ title: `校验未通过 · ${g.name}`,
      body: h('div', {}, note(e.message, 'danger'), ps.length ? h('ul', {}, ...ps.map(p => h('li', {}, p))) : null) });
  }
}

/* ---------- 归组 ---------- */
/**
 * 「同时把本组上限调到 N」的表态弹层（需求方 2026-10-20 定）。
 * 手工归组 / 跨组调剂超过本组评审对象数上限时，服务端第一次不写库，只随 409 下发 `cap_adjust`，
 * 界面在这里问一次：勾选前确认按钮不给点——与汇总表导入的「我确认这些是不同的评审组」同一形状。
 * 数字全部来自服务端（`from` / `to` / `projects` / 下限），前端不自己算，避免两边说不一样的数。
 */
function askCapAck(ca) {
  return new Promise(resolve => {
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const cb = h('input', { type: 'checkbox', onchange: () => { btn.disabled = !cb.checked; } });
    const btn = h('button', { class: 'btn primary', disabled: true, onclick: () => { done(true); m.close(); } }, `调到 ${ca.to} 项并继续`);
    const m = modal({
      title: '超过本组评审对象数上限', size: 'wide', onClose: () => done(false),
      body: h('div', {},
        note(h('div', {}, h('b', {}, `加入后「${ca.group.name}」的评审对象数将达 ${ca.projects} 项，超过本组上限 ${ca.from} 项`),
          '本次一条都没写入。要么少选几项、要么换一组，要么确认把本组上限一起抬高。'), 'warn'),
        h('div', { class: 'mt4' }, h('label', { class: 'check' }, cb, h('span', {},
          `同时把「${ca.group.name}」的评审对象数上限调到 ${ca.to} 项（原 ${ca.from} 项；只抬不降，下限 ${ca.group.min_projects} 项不动，届次参数不受影响）`))),
        h('div', { class: 'sub', style: { marginTop: '8px' } },
          '由成果信息汇总表 / 材料包导入建组归组时不需要这一步：表里写了几项就是几项，上限按实际条数自动抬。')),
      footer: h('div', { class: 'row end' },
        h('button', { class: 'btn', onClick: () => { done(false); m.close(); } }, '取消'), btn),
    });
  });
}

/** 服务端 409 里带出的上限表态载荷（没带这个字段的其他 409 一律照旧报错） */
const capAdjustOf = e => (e && e.status === 409 && e.extra && e.extra.cap_adjust) || null;

async function assignInto(g, state, picked, after) {
  if (!picked.length) { toast('请先勾选要分入的评审对象', 'warn'); return; }
  const nameOf2 = id => (state.unassigned.find(p => p.id === id) || {}).title || id;
  if (!await confirmBox({ title: '分入评审组', okText: '确认分入',
    message: `将把所选 ${picked.length} 项评审对象分入「${g.name}」。`,
    detail: `该组现 ${g.project_count} 项、评审对象数上限 ${g.max_projects} 项、下限 ${g.min_projects} 项；已汇总锁定的评审对象不允许调整。`
      + `分入后会超过上限的，系统不会自己改上限，会先问你是不是「同时把本组上限调到实际条数」。` })) return;
  const send = capAck => api.post(`/api/groups/${g.id}/projects`,
    { project_ids: picked, group_cap_ack: capAck ? '1' : undefined });
  try {
    let r;
    try { r = await send(false); }
    catch (e) {
      const ca = capAdjustOf(e);
      if (!ca) throw e;
      if (!await askCapAck(ca)) { toast('没有确认调整上限，本次一项都没分入', 'warn'); return; }
      r = await send(true);
    }
    modal({ title: `归组结果 · ${g.name}`, size: 'wide',
      body: h('div', {},
        h('div', { class: 'grid c3' },
          h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '已分入'), h('div', { class: 'v' }, (r.added || []).length)),
          h('div', { class: `stat ${(r.skipped || []).length ? 'warn' : ''}` }, h('div', { class: 'k' }, '未分入'), h('div', { class: 'v' }, (r.skipped || []).length)),
          h('div', { class: 'stat' }, h('div', { class: 'k' }, '当前组内'), h('div', { class: 'v' }, `${r.load.projects} 评审对象 / 名单 ${g.panel_count} 人`))),
        r.cap_adjust ? note(`已按你的确认把本组评审对象数上限从 ${r.cap_adjust.from} 抬到 ${r.cap_adjust.to} 项（下限不动）。`, 'ok') : null,
        (r.skipped || []).length ? h('div', { class: 'mt4' }, table({
          compact: true,
          columns: [{ title: '评审对象', render: s => nameOf2(s.id) }, { title: '原因', render: s => s.reason }],
          rows: r.skipped,
        })) : note('所选评审对象已全部分入', 'ok')) });
    await after();
  } catch (e) {
    if (e.status === 409) modal({ title: '无法分入', body: note(e.message, 'warn') });
    toastErr(e.message);
  }
}

/* ---------- 撤回未分组（下发后纠错调整） ---------- */
function withdrawProjects(g, state, picked, rows, after) {
  if (!picked.length) { toast('请先勾选要撤出的评审对象', 'warn'); return; }
  const chosen = rows.filter(r => picked.includes(r.id));
  const loads = chosen.map(r => ({ p: r, ld: loadOf(state, r.id) }));
  const recall = loads.filter(x => x.ld.unscored);
  const scored = loads.filter(x => x.ld.scored);
  const body = h('div', {},
    table({
      compact: true,
      columns: [
        { title: '评审对象', render: x => `${fmtN(x.p.recommend_seq, 0)} · ${x.p.title}` },
        { title: '生效任务', width: '90px', align: 'right', mono: true, render: x => String(x.ld.active) },
        { title: '待评（可收回）', width: '120px', align: 'right', mono: true, render: x => x.ld.unscored || '—' },
        { title: '已有分数（不允许撤）', width: '140px', align: 'right', mono: true, render: x => x.ld.scored || '—' },
      ],
      rows: loads,
    }),
    scored.length ? note(h('div', {}, h('b', {}, `${scored.length} 项已有评委提交评分，撤回会被系统挡下`),
      '分数是评审结果，撤回分组会让这部分分数失去归属。确需更换评委请在「评审任务」里逐条「替换」，或先请该评委在截止前撤回评分。'), 'danger') : null,
    recall.length ? note(`其余评审对象上有 ${recall.reduce((n, x) => n + x.ld.unscored, 0)} 条尚未提交评分的任务，勾选下面的确认后一并收回（转历史留痕，专家端立即看不到该评审对象）。`, 'warn') : null);
  formModal({
    title: `撤回未分组 · ${g.name}`, size: 'wide',
    intro: body,
    fields: [
      { name: 'reason', label: '撤回原因', type: 'textarea', required: true, colspan: true, placeholder: '如：归组有误，退回后重新按类别分组' },
      { name: 'recall', label: '收回未评分任务', type: 'checkbox', value: false, hint: recall.length ? `不勾选则这 ${recall.length} 项评审对象不撤回` : '所选评审对象没有待评任务' },
    ],
    submitText: '确认撤回',
    onSubmit: async v => {
      try {
        const r = await api.idem(`/api/groups/${g.id}/withdraw`, {
          project_ids: picked, reason: v.reason, allow_recall_unscored: !!v.recall,
        });
        showWithdrawResult(r);
        after && await after();
      } catch (e) {
        if (e.status === 409 || e.status === 400) modal({ title: '撤回未执行', body: note(e.message, 'warn') });
        else toastErr(e.message);
        throw new Error(e.message);
      }
    },
  });
}

function showWithdrawResult(r) {
  const withdrawn = r.withdrawn || [], blocked = r.blocked || [];
  const empty = Number(r.group_after) === 0;
  modal({
    title: '撤回结果', size: 'wide',
    body: h('div', {},
      h('div', { class: 'grid c4' },
        stat('已撤出', withdrawn.length, withdrawn.length ? '状态回到「已导入」' : '没有评审对象被撤出', withdrawn.length ? 'ok' : ''),
        stat('未撤出', blocked.length, blocked.length ? '原因见下' : '全部完成', blocked.length ? 'warn' : ''),
        stat('收回任务', r.recalled ?? 0, '转历史留痕，分数不受影响'),
        /* 默认下限是 1（需求方 2026-10-20 定）：撤到只剩 1 项是正常状态，不是"低于下限"；
           撤成空组才是另一件事——那时要补的是评审对象，不是去改下限。 */
        stat('组内剩余', r.group_after ?? '—',
          empty ? '本组已空，派发前先归组' : r.under_min ? '低于下限，派发会被拦下' : '仍可派发',
          (empty || r.under_min) ? 'warn' : '')),
      withdrawn.length ? table({ compact: true, columns: [
        { title: '评审对象', render: x => x.title },
        { title: '原状态', width: '110px', render: x => projTag(x.was) },
        { title: '收回任务', width: '100px', align: 'right', mono: true, render: x => String(x.tasks_recalled || 0) },
      ], rows: withdrawn }) : null,
      blocked.length ? h('div', { class: 'mt4' }, table({ compact: true, columns: [
        { title: '评审对象', render: x => x.title || x.project_id },
        { title: '为什么没撤', render: x => h('span', { class: 'err-text' }, x.reason) },
      ], rows: blocked })) : null,
      note(`「${r.group}」现剩 ${r.group_after} 项评审对象${empty ? '，本组已空：默认下限就是 1，不是参数设错了，补入评审对象后即可派发'
        : r.under_min ? `，低于下限 ${r.group_min}，请在「编辑评审组」调整下限或补入评审对象` : '。'}`,
      (empty || r.under_min) ? 'warn' : '')),
  });
}

/* ---------- 跨组调剂 ---------- */
function moveProject(g, p, state, after) {
  const others = state.groups.filter(x => x.id !== g.id);
  if (!others.length) { toast('本届次没有其他评审组，无法调剂', 'warn'); return; }
  const ld = loadOf(state, p.id);
  if (ld.scored) {
    modal({ title: '该评审对象不能跨组调剂', size: 'wide',
      body: h('div', {}, note(h('div', {}, h('b', {}, `已有 ${ld.scored} 位评委提交评分`),
        '换组会让这些分数挂到别的评审组、别人名下，汇总结果对不上。系统不允许这样改。'), 'danger'),
        h('div', { class: 'sub' }, '可以做的是：在「评审任务」里对该评委逐条「替换」（原任务与历史分数永久保留，新评委重新打分）；或请该评委在评审截止前撤回自己的评分，之后再来调剂。')) });
    return;
  }
  formModal({
    title: `跨组调剂 · ${p.title}`,
    intro: ld.unscored
      ? `该评审对象已派发 ${ld.unscored} 条未评分任务。调剂会先收回这些任务（转历史留痕），到组后需按目标组名单重新派发。`
      : '该评审对象尚未派发任务，调剂后在目标组正常派发即可',
    fields: [
      { name: 'to_group_id', label: '目标评审组', type: 'select', required: true, options: others.map(x => ({ value: x.id, label: `${x.name}（评审对象 ${x.project_count}/${x.max_projects}）` })) },
      { name: 'reason', label: '调剂原因', type: 'textarea', required: true, colspan: true, placeholder: '如：研究方向与组内定位不符，经沟通调整至信息科技组' },
      { name: 'recall', label: '收回未评分任务', type: 'checkbox', value: false, hint: ld.unscored ? `不勾选则本次调剂不执行（需收回 ${ld.unscored} 条任务）` : '所选评审对象没有待评任务' },
    ],
    onSubmit: async v => {
      const send = capAck => api.idem(`/api/groups/${g.id}/move`, {
        project_id: p.id, to_group_id: v.to_group_id, reason: v.reason,
        allow_recall_unscored: !!v.recall, group_cap_ack: capAck ? '1' : undefined,
      });
      let r = null, declined = false;
      try {
        try { r = await send(false); }
        catch (e) {
          const ca = capAdjustOf(e);
          if (!ca) throw e;
          if (!await askCapAck(ca)) declined = true;
          else r = await send(true);
        }
        if (declined) throw new Error('未确认调整本组上限，本次调剂没有执行');
        toastOk(r.message || '已完成跨组调剂');
        after && await after();
      } catch (e) {
        if (e.status === 409 && !declined) modal({ title: '调剂被拦截', body: note(e.message, 'warn') });
        else if (!declined) toastErr(e.message);
        throw new Error(e.message || '调剂失败');
      }
    },
  });
}

/* ---------- ② 设置本组固定评委名单 ---------- */
function panelEditor(ctx, g, state, reload) {
  const experts = (state.mx && state.mx.experts) || [];
  if (!experts.length) { toast('没有可用的启用专家账号', 'warn', 5200); return; }
  const current = new Set((g.panel || []).map(p => p.expert_id));
  const byId = new Map((g.panel || []).map(p => [p.expert_id, p]));
  const boxes = [];
  const list = h('div', { style: { maxHeight: '320px', overflowY: 'auto' } });
  for (const e of experts) {
    const cb = h('input', { type: 'checkbox', value: e.id, checked: current.has(e.id) });
    boxes.push(cb);
    const had = byId.get(e.id);
    list.append(h('label', { class: 'check', style: { display: 'flex', marginBottom: '6px' } }, cb,
      h('span', {}, ` ${e.name} · ${e.org_name || '—'}`),
      h('span', { class: 'sub' }, had
        ? `（本组已派 ${had.task_count ?? 0} 项，其中已交分 ${had.scored_count ?? 0} 项／方向：${e.discipline || '未填'}）`
        : `（方向：${e.discipline || '未填'}／本届次已派 ${e.load ?? 0} 项）`)));
    current.delete(e.id);
  }
  // 名单里可能存在已停用或不在本届次统计内的专家，单独列出以免被静默移出
  for (const leftoverId of current) {
    const p = (g.panel || []).find(x => x.expert_id === leftoverId);
    const cb = h('input', { type: 'checkbox', value: leftoverId, checked: true });
    boxes.push(cb);
    list.append(h('label', { class: 'check', style: { display: 'flex', marginBottom: '6px' } }, cb,
      h('span', {}, ` ${p?.name || leftoverId} · ${p?.org_name || '—'}`),
      h('span', { class: 'err-text' }, `（账号状态：${p?.account_status || '不可用'}）`)));
  }
  const counter = h('b', {}, String(boxes.filter(b => b.checked).length));
  /**
   * 取消勾选的那一刻就把后果说清：这个人在本组还有几条已提交的任务。
   * 需求 §7 第 6 条的口径是"名单一改，这些任务连同已提交分数都不再计入汇总"——
   * 分数不删、留痕可查，但均分与排名会变。管理员必须在看板上先看到这个代价。
   */
  const warn = h('div');
  const refreshCounter = () => {
    counter.textContent = String(boxes.filter(b => b.checked).length);
    clear(warn);
    const out = boxes.filter(b => !b.checked).map(b => byId.get(b.value)).filter(x => x && Number(x.scored_count) > 0);
    if (out.length) {
      warn.append(note(h('div', {}, h('b', {}, `${out.length} 位将被移出名单，且本组已提交评分`),
        h('div', {}, out.map(x => `${x.name}：${x.scored_count} 份已提交`).join('；')),
        h('div', { class: 'sub' }, '下次派发本组任务时这些任务会被收回：分数不删除，但转为「不计入」，均分与排名随之变化（在实时评分表与评分明细里以"分数＋不计"留痕可查）。要让这份评审结果继续有效，请改在「评审任务」里逐条「替换」。')), 'warn'));
    }
  };
  boxes.forEach(b => b.addEventListener('change', refreshCounter));
  const err = h('div', { class: 'err-text' });
  const pickedIds = () => boxes.filter(b => b.checked).map(b => b.value);

  const submitBtn = h('button', { class: 'btn primary' }, '保存名单');
  const syncBtn = h('button', { class: 'btn' }, '保存并派发本组任务');
  const m = modal({ title: `设置本组固定评委 · ${g.name}`, size: 'wide',
    body: h('div', {},
      h('div', { class: 'row pbar-tight' }, h('span', {}, '已选 '), counter, h('span', {}, ' 人'),
        h('span', { class: 'sub' }, '本组评委不设人数上下限，选定后每位评委都将派发本组全部评审对象'),
        h('span', { class: 'spacer', style: { flex: '1' } }),
        h('button', { class: 'btn sm ghost', onclick: () => { boxes.forEach(b => { b.checked = false; }); refreshCounter(); } }, '全不选'),
        h('button', { class: 'btn sm ghost', onclick: () => { experts.forEach((e, i) => { if (boxes[i]) boxes[i].checked = true; }); refreshCounter(); } }, '全选在册专家')),
      note(`保存即整体替换本组名单。本组已派 ${g.task_count} 条任务：被移出名单者的任务下次派发一律收回，未评分的转历史，已提交评分的转为「不计入」（分数留痕可查，但不再进均分与排名）。`, 'warn'), list, warn, err),
    footer: h('div', { class: 'row between' },
      h('span', { class: 'sub' }, `当前名单 ${g.panel_count} 人：${g.panel_names || '空'}`),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => m.close() }, '取消'), syncBtn, submitBtn)) });

  async function save(thenSync) {
    const ids = pickedIds();
    err.textContent = '';
    if (!ids.length) { err.textContent = '请至少选择一位专家'; return; }
    submitBtn.disabled = true; syncBtn.disabled = true;
    try {
      const r = await api.put(`/api/assign/groups/${g.id}/experts`, { expert_ids: ids });
      const bits = [];
      if ((r.added || []).length) bits.push(`新增 ${r.added.map(x => x.name).join('、')}`);
      if ((r.removed || []).length) bits.push(`移出 ${r.removed.length} 人`);
      if ((r.rejected || []).length) bits.push(`被拒绝：${r.rejected.map(x => `${x.expert_id.slice(0, 6)}（${x.reason}）`).join('、')}`);
      m.close();
      if (thenSync) {
        try {
          const s = await api.post(`/api/assign/groups/${g.id}/sync`, {});
          state.lastSync = { gid: g.id, r: s, at: nowStamp() };
          await reload(`名单已保存并派发：${bits.join('；') || '与原来一致'}`);
        } catch (e) {
          /* 名单已经保存成功，只是派发被完整性闸门拦下：
             不能只弹一句 toast，要把"到底还缺什么"的明细报告摊开给管理员 */
          await reload(`本组评委名单已保存${bits.length ? `：${bits.join('；')}` : ''}`);
          if (e.code === 'DISPATCH_NOT_READY') {
            openReadinessModal(ctx, { groupId: g.id, report: e.extra?.readiness, title: `派发前校验未通过 · ${g.name}` });
          } else toastErr(e.message);
          return;
        }
        return;
      }
      await reload(`本组评委名单已保存${bits.length ? `：${bits.join('；')}` : '（与原来一致）'}`);
    } catch (e) {
      err.textContent = e.message || '保存失败';   // 409/400 的中文原因原样展示
      toastErr(e.message);
    } finally { submitBtn.disabled = false; syncBtn.disabled = false; }
  }
  submitBtn.onclick = () => save(false);
  syncBtn.onclick = () => save(true);
}

/* ---------- ③ 派发本组任务 ---------- */
async function syncGroup(ctx, g, state, reload) {
  if (!g.panel_count) { toast(`评审组「${g.name}」尚未设定固定评委名单`, 'warn', 5200); return; }
  if (!g.project_count) { toast(`评审组「${g.name}」内还没有评审对象`, 'warn', 5200); return; }
  if (!await confirmBox({ title: `派发本组任务 · ${g.name}`, okText: '开始派发',
    message: `系统将按「组内 ${g.project_count} 项评审对象 × 名单内 ${g.panel_count} 位评委 = ${g.tasks_expected} 条任务」补齐缺失任务。`,
    detail: `当前名单内已派 ${panelTaskCount(g)} 条，差额 ${panelGap(g)} 条${Number(g.off_panel) ? `；另有 ${g.off_panel} 条名单外任务会在派发前收回` : ''}。派发前先收回不在名单内专家的旧任务（一律转历史留痕）；其中已提交评分的分数不删，但按「不计入」处理，均分与排名会随之变化，留痕在「评分汇总 · 实时评分表」可查。命中回避的评审对象不派发。派发前系统会自动做完整性校验，缺材料或名单不齐会被拦下。` })) return;
  try {
    const r = await api.post(`/api/assign/groups/${g.id}/sync`, {});
    state.lastSync = { gid: g.id, r, at: nowStamp() };
    await reload();
  } catch (e) {
    if (e.code === 'DISPATCH_NOT_READY') {
      openReadinessModal(ctx, { groupId: g.id, report: e.extra?.readiness, title: `派发前校验未通过 · ${g.name}` });
    } else if (e.status === 409 || e.status === 400) modal({ title: '本组无法派发', body: note(e.message, 'warn') });
    else toastErr(e.message);
  }
}

/* ---------- 单组派发结果：新派 / 未派（含回避原因）/ 收回（含已交分留痕） ---------- */
function syncResultNode(r, state) {
  const assigned = r.assigned || [];
  const skipped = r.skipped || [];
  const recalled = r.recalled || [];
  const withScore = (r.recalled || []).filter(x => x.had_submitted);
  const block = (label, rows, cols, none) => h('div', {},
    h('h4', { style: { margin: '14px 0 6px' } }, `${label}（${rows.length} 条）`),
    rows.length ? table({ compact: true, columns: cols, rows }) : h('div', { class: 'sub' }, none));
  return h('div', { style: { padding: '0 14px 14px' } },
    h('div', { class: 'grid c4' },
      stat('评审组', r.group || '—', `${r.projects ?? '—'} 项评审对象 / ${r.panel ?? '—'} 位固定评委`),
      stat('新派任务', assigned.length, '评审对象 × 名单内评委补派', assigned.length ? 'ok' : ''),
      stat('未派发', skipped.length, '命中回避或评审对象已汇总锁定', skipped.length ? 'warn' : ''),
      stat('收回任务', recalled.length, withScore.length ? `其中 ${withScore.length} 条已提交评分` : '名单外专家的旧任务', recalled.length ? 'danger' : '')),
    /**
     * 改名单的含义是"这些人不再评本组"，所以名单外的任务一律收回（需求 §7 第 6 条）：
     * 已提交的分数不删，但转为"不计入"，在评分明细与实时评分表里以 off_panel 格留痕可查。
     * 这条必须在这里点名，不能只写进日志——否则管理员事后只会发现均分变了。
     */
    withScore.length ? note(h('div', {}, h('b', {}, `${withScore.length} 条被收回的任务已提交评分`),
      h('div', {}, '分数不删除，但按「不计入」处理（均分、排名、得分表都不再包含）；在「评分汇总 · 实时评分表」与评分明细里以"分数＋不计"留痕可查。要保留这份评审结果请改用「替换评委」前先与专家确认。')), 'warn') : null,
    block('① 新派任务', assigned, [
      { title: '评审对象', render: x => x.title || titleOf(state.mx, x.project_id) },
      { title: '专家', width: '110px', render: x => x.expert },
      { title: '方式', width: '120px', render: () => tag('按组自动派发', 'blue') },
    ], '无新增任务'),
    block('② 未派发', skipped, [
      { title: '评审对象', render: x => x.title || titleOf(state.mx, x.project_id) },
      { title: '拟派专家', width: '110px', render: x => x.expert || '—' },
      { title: '原因', render: x => h('span', { class: 'err-text' }, x.reason || '未说明') },
    ], '无跳过项'),
    block('③ 收回名单外专家的任务', recalled, [
      { title: '评审对象', render: x => x.title || titleOf(state.mx, x.project_id) },
      { title: '被收回专家', width: '120px', render: x => x.expert },
      { title: '收回前状态', width: '120px', render: x => tag(TASK_LABEL[x.status_was] || x.status_was, TASK_CLS[x.status_was] || 'grey') },
      { title: '分数怎么处理', width: '170px', render: x => (x.had_submitted ? pill('已提交 → 不计入（留痕）', 'warn') : pill('未完成', 'grey')) },
    ], '无收回项'));
}

/* ---------- 一键按组派发全部 ---------- */
async function syncAll(ctx, batchId, state, reload) {
  const groups = state.groups;
  if (!groups.length) { toast('本届次还没有评审组', 'warn'); return; }
  const expected = sum(groups, g => Number(g.tasks_expected) || 0);
  const dispatched = sum(groups, panelTaskCount);
  const gaps = sum(groups, panelGap);
  if (!await confirmBox({ title: '一键派发全部组', okText: '开始派发',
    message: `将对本届次 ${groups.length} 个评审组逐一执行「收回名单外任务 → 补派缺失任务」，应派合计 ${expected} 条，当前名单内已派 ${dispatched} 条，差额 ${gaps} 条。`,
    detail: '未设名单或评审对象数越界的组、命中回避的评审对象会被跳过。名单外专家的任务一律收回：未评分的转历史，已提交评分的分数不删但转为「不计入」（留痕在实时评分表与评分明细可查）。' })) return;
  try {
    const r = await api.post('/api/assign/by-group', { batch_id: batchId });
    const results = r.results || [];
    const assigned = sum(results, x => (x.assigned || []).length);
    const skipped = sum(results, x => (x.skipped || []).length);
    const recalled = sum(results, x => (x.recalled || []).length);
    const withScore = sum(results, x => (x.recalled || []).filter(y => y.had_submitted).length);
    const failed = results.filter(x => x.error);
    const body = h('div', {},
      h('div', { class: 'grid c4' },
        stat('评审组', r.groups ?? results.length, failed.length ? `${failed.length} 个组未能执行` : '全部执行完成', failed.length ? 'warn' : 'ok'),
        stat('新派任务', r.assigned ?? assigned, '方式：按组自动派发', assigned ? 'ok' : ''),
        stat('未派发', r.skipped ?? skipped, '多为回避冲突或评审对象已汇总锁定', skipped ? 'warn' : ''),
        stat('收回任务', recalled, withScore ? `其中 ${withScore} 条已提交评分（转不计入）` : '名单外专家的旧任务', recalled ? 'danger' : '')),
      failed.length ? note(h('ul', {}, ...failed.map(x => h('li', {}, `${x.group}：${x.error}`))), 'warn') : null,
      withScore ? note(`有 ${withScore} 条被收回的任务已提交评分：分数不删除，但按「不计入」处理，均分与排名随之变化；留痕可在「评分汇总 · 实时评分表」与评分明细里查。`, 'warn') : null,
      h('div', { class: 'mt4' }, table({ compact: true, columns: [
        { title: '评审组', width: '200px', render: x => x.group },
        { title: '评审对象/评委', width: '110px', render: x => `${x.projects ?? '—'} / ${x.panel ?? '—'}` },
        { title: '新派', width: '70px', align: 'right', render: x => String((x.assigned || []).length) },
        { title: '跳过', width: '70px', align: 'right', render: x => String((x.skipped || []).length) },
        { title: '收回', width: '96px', align: 'right', render: x => {
          const rc = (x.recalled || []).filter(y => y.had_submitted).length;
          return `${(x.recalled || []).length}${rc ? `（已交分 ${rc}）` : ''}`;
        } },
        { title: '说明', render: x => x.error || ((x.skipped || []).length
          ? h('div', {}, ...x.skipped.map(s => h('div', { class: 'sub' }, `· ${s.title}${s.expert ? ` × ${s.expert}` : ''}：${s.reason}`)))
          : h('span', { class: 'sub' }, '无')) },
      ], rows: results, empty: '没有可派发的评审组' })));
    const m = modal({ title: '一键派发结果', size: 'xwide', body,
      footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => { m.close(); reload('派发完成，数据已刷新'); } }, '刷新并关闭')) });
  } catch (e) {
    if (e.code === 'DISPATCH_NOT_READY') {
      openReadinessModal(ctx, { report: e.extra?.readiness, title: '派发前校验未通过' });
    } else if (e.status === 409 || e.status === 400) modal({ title: '派发未完成', body: note(e.message, 'warn') });
    else toastErr(e.message);
  }
}

/* ---------- 名单核对（原「组内明细」） ---------- */
function groupDetail(g, state) {
  const mx = state.mx;
  const ids = new Set((g.panel || []).map(p => p.expert_id));
  const rows = (mx.projects || []).filter(p => p.group_id === g.id);
  const cells = [];
  for (const p of rows) {
    for (const e of (mx.experts || [])) {
      const st = (mx.matrix[p.id] || {})[e.id];
      if (!st) continue;
      cells.push({ project: `${p.recommend_seq ?? '—'} · ${p.title}`, expert: e.name, inPanel: ids.has(e.id), status: st });
    }
  }
  const box = modal({ title: `名单核对 · ${g.name}`, size: 'wide',
    body: h('div', {},
      h('div', { class: 'kv' },
        h('div', { class: 'k' }, '固定评委'), h('div', {}, g.panel_names || '尚未设定'),
        h('div', { class: 'k' }, '组内评审对象'), h('div', {}, `${g.project_count} 项（限 ${g.min_projects}~${g.max_projects}）`),
        h('div', { class: 'k' }, '应派 / 已派'), h('div', {}, `${g.tasks_expected} / ${panelTaskCount(g)}，差额 ${panelGap(g)}${Number(g.off_panel) ? `（另有 ${g.off_panel} 条名单外任务待收回）` : ''}`)),
      /* 名单与任务不一致时（改过名单还没派发）如实列出，并说清下一次派发会发生什么 */
      Number(g.off_panel) ? note(h('div', {}, h('b', {}, `${g.off_panel} 条生效任务落在名单外评委手上`),
        h('div', {}, '下一次派发本组任务时它们一律收回：未评分的转历史；已提交评分的分数不删，但转为「不计入」（均分与排名随之变化，实时评分表与评分明细留痕可查）。要保住这份评审结果请改用「替换评委」。')), 'warn') : null,
      table({ compact: true, columns: [
        { title: '评审对象', render: c => c.project },
        { title: '专家', width: '96px', render: c => c.expert },
        { title: '是否在名单', width: '104px', render: c => (c.inPanel ? pill('在名单内', 'ok') : pill('不在名单', 'warn')) },
        { title: '任务状态', width: '96px', render: c => tag(TASK_LABEL[c.status] || c.status, TASK_CLS[c.status] || 'grey') },
        { title: '下次派发时', width: '120px', render: c => (c.inPanel ? h('span', { class: 'sub' }, '不变')
          : pill(taskHasScore(c.status) ? '收回 → 不计入' : '收回转历史', taskHasScore(c.status) ? 'danger' : 'grey')) },
      ], rows: cells, empty: '该组评审对象尚无生效评审任务' })),
    footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => box.close() }, '关闭')) });
}

/* ================= 分配矩阵（核对与个别微调） ================= */
function matrixTab(ctx, batchId, state, reload) {
  const mx = state.mx;
  const host = h('div');
  const taskOf = {};
  state.tasks.forEach(t => { taskOf[`${t.project_id}:${t.expert_id}`] = t; });

  const assigned = mx.projects.reduce((n, p) => n + (p.expert_count || 0), 0);
  const recheck = mx.projects.reduce((n, p) => n + Object.values(mx.matrix[p.id] || {}).filter(s => s === 'needs_recheck').length, 0);

  host.append(h('div', { class: 'grid c4' },
    stat('评审对象', mx.projects.length, `当前生效任务 ${assigned} 条`),
    stat('在册专家', mx.experts.length, '仅统计启用状态的专家账号'),
    stat('无人可评评审对象', mx.insufficient.length, mx.insufficient.length ? '本组尚未指定任何固定评委' : '全部评审对象均已配上评委', mx.insufficient.length ? 'warn' : 'ok'),
    stat('需重评任务', recheck, '材料实质更新后待专家重新确认', recheck ? 'danger' : '')));

  if (mx.insufficient.length) {
    host.append(note(h('div', {}, h('b', {}, `${mx.insufficient.length} 项评审对象还没有评委`),
      h('ul', {}, ...mx.insufficient.slice(0, 8).map(p => h('li', {},
        `${p.recommend_seq ?? '—'} · ${p.title}（${p.group_name || '未分组'}，请先在该组指定固定评委）`)),
        mx.insufficient.length > 8 ? h('li', { class: 'sub' }, `…另有 ${mx.insufficient.length - 8} 项`) : null)), 'warn'));
  }

  host.append(h('div', { class: 'row pbar' },
    h('button', { class: 'btn', onclick: () => reload('矩阵已刷新') }, '刷新矩阵'),
    h('span', { class: 'spacer', style: { flex: '1' } }),
    legend('p', '未分配'), legend('i', '进行中'), legend('s', '已提交'), legend('r', '需重评')));

  const head = h('tr', {}, h('th', { style: { minWidth: '280px' } }, '评审对象 \\ 专家'),
    ...mx.experts.map(e => h('th', { class: 'rot' }, h('div', {}, `${e.name} · ${shortOrg(e.org_name)}`))));
  const tbody = h('tbody');
  for (const p of mx.projects) {
    const row = h('tr', {}, h('td', {},
      h('b', { style: { fontFamily: 'var(--mono)' } }, `${p.recommend_seq ?? '—'}`), ' ', p.title, ' ',
      tag(PROJ_LABEL[p.status] || p.status, 'plain'), ' ',
      h('span', { class: 'sub' }, `已配 ${p.expert_count}${p.group_name ? ` ｜ ${p.group_name}` : ''}`)));
    for (const e of mx.experts) {
      const st = (mx.matrix[p.id] || {})[e.id];
      row.append(h('td', { class: 'cell' }, h('button', {
        class: 'matrix-cell', type: 'button', title: `${p.title} × ${e.name}：${st ? TASK_LABEL[st] : '未分配'}`,
        'aria-label': `${p.title} × ${e.name}：${st ? TASK_LABEL[st] : '未分配'}`,
        onclick: () => cellMenu(ctx, batchId, state, p, e, st, taskOf[`${p.id}:${e.id}`], reload),
      }, h('span', { class: `sq ${st ? (SQ[st] || 'p') : 'p'}` }, MARK[st] || ''))));
    }
    tbody.append(row);
  }
  host.append(h('div', { class: 'table-wrap', style: { maxHeight: '62vh', overflowY: 'auto' } },
    h('table', { class: 'tbl matrix compact' }, h('thead', {}, head), tbody)));
  return host;
}

function cellMenu(ctx, batchId, state, p, e, st, task, reload) {
  void ctx;
  const g = (state.groups || []).find(x => x.id === p.group_id);
  const inPanel = !!(g && (g.panel || []).some(x => x.expert_id === e.id));
  const body = h('div', {},
    h('div', { class: 'kv' },
      h('div', { class: 'k' }, '评审对象'), h('div', {}, `${p.recommend_seq ?? '—'} · ${p.title}`),
      h('div', { class: 'k' }, '评审组'), h('div', {}, g ? `${g.name}（固定评委 ${g.panel_count} 人）` : '未分组'),
      h('div', { class: 'k' }, '专家'), h('div', {}, `${e.name}（${e.org_name || '—'}）`),
      h('div', { class: 'k' }, '是否在该组固定评委名单内'), h('div', {}, p.group_id
        ? (inPanel ? pill('在名单内', 'ok') : pill('不在名单内', 'warn'))
        : h('span', { class: 'sub' }, '该评审对象尚未分组')),
      h('div', { class: 'k' }, '学科方向'), h('div', {}, e.discipline || '—'),
      h('div', { class: 'k' }, '本届次负载'), h('div', {}, `${e.load} 项`),
      h('div', { class: 'k' }, '当前状态'), h('div', {}, st ? tag(TASK_LABEL[st] || st, TASK_CLS[st] || 'grey') : tag('未分配', 'grey'))));
  if (!st && p.status === 'imported') body.append(note('该评审对象尚未分组，无法补派。请先在「建组·评委·派发」把它归入某个评审组。', 'warn'));
  if (!st && g && !inPanel) body.append(note(h('div', {},
    h('b', {}, '该专家不在本组固定评委名单内。'),
    '此处仅对这一项评审对象补派；下次派发本组任务时这条会被收回（若已提交评分，收回后按「不计入」处理）。'), 'warn'));
  if (st && !inPanel) body.append(note(h('div', {},
    h('b', {}, '该专家已不在本组名单内，但任务仍生效。'),
    taskHasScore(st)
      ? '下次派发本组任务时这条会被收回，其已提交分数转为「不计入」（留痕可查）。要保留结果并换人重评，请用下面「替换该评委」。'
      : '下次派发本组任务时这条会被收回（转历史留痕）。要立刻收回请到「评审任务」点「收回」。'), 'warn'));
  const foot = h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => m.close() }, '关闭'));
  const m = modal({ title: st ? '该评委已分配，可执行的操作' : '为该项评审对象个别补派评委',
    body, footer: h('div', { class: 'row between' }, h('span', { class: 'sub' }, ''), foot) });

  if (!st) {
    if (p.status === 'imported') return;
    foot.append(h('button', { class: 'btn primary', onclick: async ev => {
      ev.target.disabled = true;
      try {
        const r = await api.idem('/api/assign/one', { batch_id: batchId, project_id: p.id, expert_id: e.id });
        toastOk(`已将「${p.title}」补派给 ${r.expert_name}`);
        m.close(); reload();
      } catch (er) {
        if (er.status === 409) modal({ title: '补派被拦截', body: note(er.message, 'danger') });
        else toastErr(er.message);
        ev.target.disabled = false;
      }
    } }, '补派给该专家'));
  } else {
    foot.append(task
      ? h('button', { class: 'btn primary', onclick: () => { m.close(); replaceTask(batchId, state, task, reload); } }, '替换该评委')
      : h('button', { class: 'btn', disabled: true }, '替换该评委'));
    if (!task) body.append(note('未找到对应任务记录', 'warn'));
  }
}

/* ---------- 替换评委（矩阵与任务列表共用） ---------- */
function replaceTask(batchId, state, task, reload) {
  void batchId;
  if (!task) { toast('缺少任务记录，无法替换', 'warn'); return; }
  if (task.status === 'replaced') { toast('该任务已是历史记录，不能替换', 'warn'); return; }
  formModal({
    title: `替换评委 · ${task.title || ''}`,
    intro: `被替换的任务（原专家 ${task.expert_name || ''}${task.total_score ? `，有效分 ${fmtN(task.total_score)}` : ''}）转为历史保留，分数不再计入汇总；新专家需重新打分，建议取自该组固定评委名单。`,
    fields: [
      { name: 'new_expert_id', label: '新评委', type: 'select', required: true,
        options: state.mx.experts.filter(e => e.id !== task.expert_id).map(e => ({ value: e.id, label: `${e.name} · ${e.org_name || '—'}（负载 ${e.load}）` })) },
      { name: 'reason', label: '替换原因', type: 'textarea', required: true, colspan: true, placeholder: '如：本人申请回避 / 因公无法参评 / 学科方向不匹配' },
    ],
    submitText: '确认替换',
    onSubmit: async v => {
      try {
        await api.idem('/api/assign/replace', { task_id: task.id, new_expert_id: v.new_expert_id, reason: v.reason });
        reload('已完成替换，原任务与历史分数保留');
      } catch (e) {
        if (e.status === 409) modal({ title: '替换被拦截', body: note(e.message, 'danger') });
        toastErr(e.message);
        throw new Error(e.message);
      }
    },
  });
}

/* ---------- 收回单条未评分任务（下发后纠错的第一步：先收回，再改分组/名单） ---------- */
function recallOne(batchId, state, task, reload) {
  void batchId; void state;
  formModal({
    title: `收回任务 · ${task.title || ''}`,
    intro: `专家 ${task.expert_name || ''} 对该评审对象尚未提交评分。收回后任务转为历史留痕（不删除），该专家立即看不到这份评审对象；要让别人评请用「替换」。`,
    fields: [
      { name: 'reason', label: '收回原因', type: 'textarea', required: true, colspan: true, placeholder: '如：该评审对象将调剂至其他评审组 / 名单调整后经沟通收回' },
    ],
    submitText: '确认收回',
    onSubmit: async v => {
      try {
        const r = await api.idem('/api/assign/recall', { task_ids: [task.id], reason: v.reason });
        toastOk(r.message || '任务已收回');
        reload();
      } catch (e) {
        if (e.status === 409) modal({ title: '收回被拦截', body: note(e.message, 'warn') });
        else toastErr(e.message);
        throw new Error(e.message);
      }
    },
  });
}

/* ================= 评审任务列表（微调） ================= */
function tasksTab(ctx, batchId, state, reload) {
  void ctx;
  const f = { status: '', group_id: '', expert_id: '' };
  const host = h('div');
  const out = h('div');
  const mk = (opts, key, label, w) => h('select', { style: { width: w }, onchange: e => { f[key] = e.target.value; load(); } },
    h('option', { value: '' }, label), ...opts.map(o => h('option', { value: o.value, selected: f[key] === o.value }, o.label)));
  const selStatus = mk(Object.entries(TASK_LABEL).map(([k, v]) => ({ value: k, label: v })), 'status', '全部状态', '150px');
  const selGroup = mk(state.groups.map(g => ({ value: g.id, label: g.name })), 'group_id', '全部评审组', '200px');
  const selExpert = mk(state.mx.experts.map(e => ({ value: e.id, label: `${e.name} · ${e.org_name || ''}` })), 'expert_id', '全部专家', '220px');
  host.append(h('div', { class: 'row pbar' },
    selStatus, selGroup, selExpert,
    h('button', { class: 'btn sm ghost', onclick: () => {
      f.status = ''; f.group_id = ''; f.expert_id = '';
      /* L-02：清 f 只清数据，控件必须一起回到「全部」，否则界面显示的筛选与列表对不上 */
      selStatus.value = ''; selGroup.value = ''; selExpert.value = '';
      load();
    } }, '清除筛选')));
  host.append(out);
  let loadSeq = 0;

  async function load() {
    const seq = ++loadSeq;
    clear(out).append(skeleton(2));
    let d;
    try { d = await api.get('/api/assign/tasks', { batch_id: batchId, status: f.status || undefined, group_id: f.group_id || undefined, expert_id: f.expert_id || undefined }); }
    catch (e) { if (seq !== loadSeq) return; clear(out).append(note(`加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    if (seq !== loadSeq) return;
    const rows = d.tasks || [];
    state.methods = d.methods || state.methods;
    clear(out).append(card(`评审任务（${rows.length} 条）`, table({
      compact: true,
      columns: [
        { title: '原始序号', width: '84px', mono: true, render: t => fmtN(t.recommend_seq, 0) },
        { title: '评审对象', render: t => t.title },
        { title: '专家', width: '96px', render: t => t.expert_name },
        { title: '单位', width: '190px', render: t => t.org_name || '—' },
        { title: '评审组', width: '150px', render: t => t.group_name || '—' },
        { title: '方式', width: '120px', render: t => methodOf(state, t.assign_method) },
        { title: '状态', width: '90px', render: t => tag(TASK_LABEL[t.status] || t.status, TASK_CLS[t.status] || 'grey') },
        { title: '总分', width: '80px', align: 'right', mono: true, render: t => fmtN(t.total_score) },
        { title: '材料版本', width: '80px', align: 'right', mono: true, render: t => (t.ver_no ? `v${t.ver_no}` : '—') },
        { title: '提交时间', width: '130px', render: t => fmtDT(t.submitted_at) },
        { title: '操作', width: '150px', render: t => h('div', { class: 'ops' },
          t.status === 'replaced' ? null : h('button', { class: 'btn sm', onclick: () => replaceTask(batchId, state, t, reload) }, '替换'),
          /**
           * 「收回」只给还没交分的任务。已经交了分的连按钮都不出现——
           * 与其让管理员点下去被 409 挡回来，不如直接把这条路藏起来，只留「替换」。
           */
          taskIsRecallable(t.status) ? h('button', { class: 'btn sm danger', onclick: () => recallOne(batchId, state, t, reload) }, '收回') : null) },
      ],
      rows, empty: '没有符合条件的评审任务',
    }), { tight: true }));
  }
  load();
  return host;
}

/* ================= 替换历史 ================= */
async function historyTab(batchId, state) {
  const d = await api.get('/api/assign/tasks/history', { batch_id: batchId });
  return h('div', {},
    table({ compact: true, columns: [
      { title: '评审对象', render: t => t.title },
      { title: '原专家', width: '100px', render: t => t.expert_name },
      { title: '原状态', width: '90px', render: t => tag(TASK_LABEL[t.status] || t.status, TASK_CLS[t.status] || 'grey') },
      { title: '方式', width: '120px', render: t => methodOf(state, t.assign_method) },
      { title: '分配时间', width: '130px', render: t => fmtDT(t.assigned_at) },
      { title: '收回/替换时间', width: '130px', render: t => fmtDT(t.replaced_at) },
      { title: '操作人', width: '96px', render: t => t.replaced_by_name || '—' },
      { title: '原因', render: t => t.replace_reason || '—' },
    ], rows: d.tasks || [], empty: '尚无替换或收回记录' }));
}

/* ================= 回避留痕 ================= */
async function avoidTab(batchId, state) {
  void batchId;
  const mx = state.mx;
  const host = h('div');
  const out = h('div');
  const parse = raw => { try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return []; } };
  async function load(pid) {
    if (!pid) { clear(out).append(empty('未选择评审对象')); return; }
    clear(out).append(skeleton(2));
    let d;
    try { d = await api.get('/api/assign/avoid-log', { project_id: pid }); }
    catch (e) { clear(out).append(note(`加载失败：${e.message}`, 'danger')); toastErr(e.message); return; }
    const rows = (d.logs || []).map(x => ({ ...x, rs: parse(x.reasons) }));
    clear(out).append(table({ compact: true, columns: [
      { title: '专家', width: '110px', render: x => nameOf(mx, x.expert_id) },
      { title: '判定', width: '96px', render: x => x.conflict ? pill('需回避', 'danger') : pill('校验通过', 'ok') },
      { title: '回避依据', render: x => x.rs.length ? h('div', {}, ...x.rs.map(r => h('div', {}, `${r.type} 类：${r.reason}`))) : h('span', { class: 'sub' }, '未发现冲突') },
      { title: '校验时间', width: '140px', render: x => fmtDT(x.checked_at) },
    ], rows, empty: '该评审对象暂无回避校验记录' }));
  }
  host.append(h('div', { class: 'row pbar' }, h('label', {}, '评审对象'),
    h('select', { style: { width: '380px' }, onchange: e => load(e.target.value) },
      h('option', { value: '' }, '请选择评审对象'),
      ...mx.projects.map(p => h('option', { value: p.id }, `${p.recommend_seq ?? '—'} · ${p.title}`)))),
    out);
  clear(out).append(empty('请选择评审对象查看回避留痕'));
  return host;
}
