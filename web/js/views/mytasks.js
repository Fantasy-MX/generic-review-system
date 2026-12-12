import { api } from '../api.js';
import { h, card, table, pill, note, fmtDT, fmtN, toastErr, TASK_CLS, skeleton } from '../ui.js';
import { TASK_LABEL } from '../domain.js';

export const title = '待评列表';

/** 未评完的状态：排在列表最前并做视觉突出 */
const OPEN_STATES = ['needs_recheck', 'pending', 'in_progress'];
/** 排序权重：需重评最急，其次未开始、进行中，最后是已提交/已重提 */
const RANK = { needs_recheck: 0, pending: 1, in_progress: 2, submitted: 3, resubmitted: 4 };

let tickTimer = null;

/* 服务端时间为 "YYYY-MM-DD HH:MM:SS"（本地时区），手工解析避免浏览器差异 */
function parseDT(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
}
function remain(end) {
  const d = parseDT(end);
  if (!d) return { text: '未设置截止时间', expired: false, soon: false };
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return { text: `已于 ${fmtDT(end)} 截止，逾期不可提交`, expired: true, soon: true };
  const day = Math.floor(ms / 86400000), hr = Math.floor((ms % 86400000) / 3600000), min = Math.floor((ms % 3600000) / 60000);
  return { text: `距截止还剩 ${day} 天 ${hr} 小时 ${min} 分`, expired: false, soon: day < 2 };
}

export async function render(ctx, params) {
  const wrap = h('div');
  const batchId = ctx.store.batchId;
  if (!batchId) { wrap.append(note('当前账号未关联任何评审届次', 'warn')); return wrap; }

  wrap.append(card('我的评审任务', skeleton(4)));
  let d;
  try { d = await api.get('/api/review/tasks', { batch_id: batchId }); }
  catch (e) {
    toastErr(e.message || '待评任务加载失败');
    wrap.replaceChildren(card('加载失败', h('div', {}, h('p', { class: 'err-text' }, e.message || '接口不可用'),
      h('button', { class: 'btn', onclick: () => ctx.reload() }, '重试'))));
    return wrap;
  }
  wrap.replaceChildren();

  const tasks = d.tasks || [];
  const counts = d.counts || {};
  const overdue = Number(d.overdue || 0);
  const totalAll = Object.values(counts).reduce((a, b) => a + Number(b || 0), 0);
  const batchRow = tasks[0];
  /* 横幅上的截止取"这个专家自己任务上的生效截止"（接口每行已带回 deadline：分组窗口上线后它是
     本组与届次里较早的那个），不再取届次的 review_end。一位专家可以同时在几个组里、各组窗口不同，
     只看届次会出现"横幅写还剩 40 天、点进去每份都被 409 挡回来说本组早已截止"的自相矛盾（真点实测到）。
     取法与这条横幅要回答的问题一致——"我还能干到什么时候"：
       · 手里有没评完的 → 报这批里**最早还开着**的那个（最紧的闸门）；全都关了就报最后关的那个；
       · 都交完了 → 报全部任务里最晚关的那个（撤回窗口还在的时间内）；
       · 一个任务都没有（或接口没带截止）→ 才兜到届次。 */
  const openTasks = tasks.filter(t => OPEN_STATES.includes(t.status));
  const endOf = t => String(t?.deadline || t?.review_end || '');
  const sortEnds = arr => arr.map(endOf).filter(Boolean).sort();
  const openEnds = sortEnds(openTasks);
  const allEnds = sortEnds(tasks);
  const stillOpen = openEnds.filter(e => !remain(e).expired);
  const reviewEnd = (openEnds.length ? (stillOpen[0] || openEnds[openEnds.length - 1]) : allEnds[allEnds.length - 1])
    || batchRow?.review_end || ctx.store.batches.find(b => b.id === batchId)?.review_end || '';
  const openCount = totalAll - Number(counts.submitted || 0) - Number(counts.resubmitted || 0);
  /* 同时在几个组里、各组截止不同时，横幅那一个数只是最紧的一道闸，把其余的也说出来 */
  const distinctEnds = [...new Set(allEnds)];

  /* 第一视觉位：一条紧凑待评条（待评数量 + 截止倒计时 + 继续评审 + 刷新） */
  const firstOpen = openTasks[0];
  const doneCount = Number(counts.submitted || 0) + Number(counts.resubmitted || 0);
  const clockEl = h('span', { class: 'sub' });
  const updClock = () => {
    if (!wrap.isConnected) { clearInterval(tickTimer); tickTimer = null; return; }
    const rm = remain(reviewEnd);
    clockEl.textContent = rm.text;
    clockEl.style.color = rm.expired ? 'var(--danger)' : rm.soon ? 'var(--warn)' : 'inherit';
    clockEl.style.fontWeight = rm.soon || rm.expired ? '700' : '400';
  };
  const rm0 = remain(reviewEnd);
  wrap.append(h('div', { class: 'hero-task compact' },
    h('div', { class: 'hero-main' },
      h('span', { class: 'hero-k' }, '待评任务'),
      h('span', { class: 'hero-n' }, String(openCount)),
      h('span', { class: 'hero-s' }, !totalAll ? '暂无分配给你的评审任务' : openCount ? `共 ${totalAll} 项分配给你，还有 ${openCount} 项未评完` : '全部任务已提交完成'),
      overdue ? h('span', { class: 'pill danger' }, `逾期 ${overdue} 项`) : null),
    h('div', { class: 'row' },
      !reviewEnd ? null : rm0.expired ? pill('已截止 · 不可再提交', 'danger') : pill(`截止 ${fmtDT(reviewEnd)}`, 'plain'),
      clockEl,
      firstOpen ? h('button', { class: 'btn primary', onclick: () => ctx.go('console', { task: firstOpen.task_id }) }, '继续评审') : null,
      h('button', { class: 'btn', onclick: () => ctx.reload() }, '刷新'))));
  if (distinctEnds.length > 1) {
    wrap.append(h('div', { class: 'sub', style: { margin: '-2px 0 8px' } },
      `你在 ${new Set(tasks.map(t => t.group_name).filter(Boolean)).size || distinctEnds.length} 个评审组里，各组评审时间不同：`
      + distinctEnds.map(e => `${fmtDT(e)}（${remain(e).expired ? '已截止' : '还开着'}）`).join(' · ')
      + '。上面显示的是离你最近的那道闸。'));
  }
  updClock();
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(updClock, 30000);

  if (rm0.expired) wrap.append(note(`你的评审窗口已于 ${fmtDT(reviewEnd)} 截止，正式提交与撤回均已关闭`, 'danger'));

  /* 一个列表装下全部任务：未评完的排在最前并做视觉突出 */
  /* 顺序直接采用服务端返回序（services/review.mjs 的 TASK_ORDER_BY 是本系统唯一排序口径）：
     前端不再按组名/组内序号重排，否则屏幕顺序会与"第 N / 共 M 项"、上一条/下一条各说一套。 */
  const sorted = tasks;

  /* 前端过滤：评审对象名称 / 组内序号 / 完成单位 / 评审组 / 状态，任务量几十项时能立刻定位 */
  const filter = { kw: '', onlyOpen: false };
  const match = r => {
    if (filter.onlyOpen && !OPEN_STATES.includes(r.status)) return false;
    const k = filter.kw.trim().toLowerCase();
    if (!k) return true;
    return [r.group_seq, r.title, r.recommend_unit, r.group_name, TASK_LABEL[r.status] || r.status, r.category_name, r.category_code]
      .some(v => String(v ?? '').toLowerCase().includes(k));
  };
  const tbl = table({
    columns: [
      { title: '组内序号', width: '84px', mono: true, sortValue: r => r.group_seq, render: r => r.group_seq ?? '—' },
      { title: '评审对象名称', sortValue: r => r.title, render: r => h('div', {},
        h('div', { style: { fontWeight: OPEN_STATES.includes(r.status) ? '700' : '500' } }, r.title),
        r.status === 'needs_recheck' ? h('div', { class: 'sub', style: { color: 'var(--danger)' } }, '材料已实质修改，请重新确认评分') : null) },
      { title: '类别', sortValue: r => r.category_code, render: r => h('div', {}, h('div', {}, r.category_name || '—'), h('div', { class: 'sub' }, r.category_code || '')) },
      { title: '完成单位', sortValue: r => r.recommend_unit, render: r => r.recommend_unit || '—' },
      { title: '评审组', sortValue: r => r.group_name, render: r => r.group_name || '—' },
      { title: '材料', width: '70px', mono: true, align: 'right', sortValue: r => r.material_count || 0, render: r => `${r.material_count || 0} 份` },
      { title: '当前有效分', width: '104px', mono: true, align: 'right', sortValue: r => r.cur_total, render: r => (r.cur_total === null || r.cur_total === undefined ? '—' : fmtN(r.cur_total)) },
      { title: '状态', width: '96px', sortValue: r => RANK[r.status] ?? 99, render: r => pill(TASK_LABEL[r.status] || r.status, TASK_CLS[r.status] || 'grey') },
      { title: '提交时间', width: '140px', sortValue: r => r.cur_submitted_at, render: r => fmtDT(r.cur_submitted_at) },
      { title: '操作', width: '168px', render: r => h('div', { class: 'ops' },
        h('button', { class: OPEN_STATES.includes(r.status) ? 'btn sm primary' : 'btn sm', onclick: () => ctx.go('console', { task: r.task_id }) },
          r.status === 'needs_recheck' ? '重新评审' : OPEN_STATES.includes(r.status) ? '进入评审' : '查看'),
        h('button', { class: 'btn sm ghost', onclick: () => ctx.go('console', { task: r.task_id, pane: 'mat' }) }, '材料')) },
    ],
    rows: sorted.filter(match),
    compact: true,
    sortable: true,
    rowKey: 'task_id',                      // 排序后行身份必须稳定
    empty: filter.kw || filter.onlyOpen ? '没有符合筛选条件的任务，请清空关键词或取消“只看未评完”' : '还没有分配给你的评审任务，请联系管理员确认任务分配',
    rowClass: r => (OPEN_STATES.includes(r.status) ? 'row-open' : ''),
  });
  const kwIn = h('input', { class: 'task-search', type: 'search', placeholder: '搜评审对象名称 / 组内序号 / 完成单位 / 评审组 / 状态' });
  const syncEmpty = () => tbl.setEmpty(filter.kw || filter.onlyOpen ? '没有符合筛选条件的任务，请清空关键词或取消“只看未评完”' : '还没有分配给你的评审任务，请联系管理员确认任务分配');
  kwIn.addEventListener('input', () => { filter.kw = kwIn.value; tbl.setRows(sorted.filter(match)); syncEmpty(); syncCount(); });
  const openCb = h('input', { type: 'checkbox', onchange: () => { filter.onlyOpen = openCb.checked; tbl.setRows(sorted.filter(match)); syncEmpty(); syncCount(); } });
  const hitCount = h('span', { class: 'sub' });
  const syncCount = () => { hitCount.textContent = `显示 ${sorted.filter(match).length} / ${sorted.length} 项`; };
  syncCount();

  /* 汇总表入口：紧跟"待办 N 项已置顶"之后，用大号主色按钮，避免又小又偏右看不到 */
  const switchBtn = h('button', { class: 'btn lg primary', onclick: () => ctx.go('grid') }, '改用汇总表连续打分');

  wrap.append(card('我的评审任务', tbl, {
    sub: h('span', { class: 'row task-hd' },
      h('span', {}, openCount ? `待办 ${openCount} 项已置顶` : '全部已提交'), switchBtn,
      kwIn, h('label', { class: 'check' }, openCb, '只看未评完'), hitCount),
  }));

  return wrap;
}
