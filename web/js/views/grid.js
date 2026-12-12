import { api, rid } from '../api.js';
import { h, card, table, tag, pill, note, modal, toast, toastOk, toastErr, fmtN, fmtDT, clear, formModal, confirmBox, TASK_CLS, skeleton } from '../ui.js';
import { TASK_LABEL, taskIsSubmitted } from '../domain.js';
import { setLeaveGuard, clearLeaveGuard } from '../route.js';

export const title = '汇总表打分';

/** 状态排序权重：待办在前、已办在后（与待评列表口径一致） */
const TASK_ORDER = { needs_recheck: 0, pending: 1, in_progress: 2, submitted: 3, resubmitted: 4, replaced: 5 };
const WITHDRAW_REASON = '在汇总表撤回评分，修改后重新提交';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const responseModeLabel = mode => mode === 'indicator' ? '指标评分' : mode === 'qualitative' ? '定性评价' : '整体评分';

/** "2026-11-20 18:00:00" → 毫秒时间戳（本地时区）；解析失败返回 0 */
function toTs(s) {
  if (!s) return 0;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
  const t = Date.parse(String(s));
  return Number.isNaN(t) ? 0 : t;
}
function numOrNull(v) {
  return (v === null || v === undefined || Number.isNaN(Number(v))) ? null : Number(v);
}

export async function render(ctx, params) {
  const wrap = h('div');
  const batchId = ctx.store.batchId;
  if (!batchId) { wrap.append(note('当前账号未关联评审届次。', 'warn')); return wrap; }

  wrap.append(card('汇总表打分', skeleton(5)));
  let d;
  try { d = await api.get('/api/review/grid', { batch_id: batchId }); }
  catch (e) {
    toastErr(e.message || '汇总表加载失败');
    wrap.replaceChildren(card('加载失败', h('div', {}, h('p', { class: 'err-text' }, e.message || '接口不可用'),
      h('button', { class: 'btn', onclick: () => ctx.reload() }, '重试'))));
    return wrap;
  }
  wrap.replaceChildren();

  const refs = d.reference_indicators || [];
  const bands = d.bands || [];
  const totalScore = Number((d.template && d.template.total_score) || 100);
  const genericMode = String(d.response_mode || (d.template && d.template.response_mode) || 'total_only') !== 'total_only';
  const recommendationMode = genericMode && String(d.response_mode || (d.template && d.template.response_mode)) === 'qualitative';
  /* 默认序直接采用服务端返回序（services/review.mjs 的 TASK_ORDER_BY）：
     前端不再自己按状态 + 组名重排，避免与待评列表/工作台位置各排一套。 */
  const rows = (d.rows || []).slice();
  /* 截止时间：优先接口/行数据里的 expired 标记，其次届次的 review_end */
  const batchEnd = toTs((d.batch && d.batch.review_end)
    || (ctx.store.batches.find(b => b.id === batchId) || {}).review_end || '');

  /* task_id -> { total, opinion, grade, totalInput, gradeTag, gradeHint, el } */
  const R = new Map();
  /* 未保存输入登记：汇总表分数只存内存，切页/回退会整页重渲染而丢分（2026-11-07 交互审阅）。
     填了分但还没暂存/提交的行记在这里，离开前由路由守卫问一句；保存/提交/撤回成功后逐行销账。 */
  const dirty = new Set();
  const saving = new Set();          // 单行保存/提交在途：按钮连点不重复写入（M-12）
  let batchBusy = false;             // 批量动作在途：避免两次批量各发一套请求
  let exporting = false;             // 导出在途：连点不重复生成整份工作簿
  /* R-03（第二轮）：一次用户动作固定一个请求号，网络结果未知后重试走服务端幂等回放。
     成功（拿到 HTTP 响应）即销号，撤回后重提或改分重交会重新取号；批量按"这一片的任务集合 + 发送内容"取号。 */
  const idemRids = new Map();
  const ridOf = key => {
    if (!idemRids.has(key)) idemRids.set(key, rid());
    return idemRids.get(key);
  };
  const dropRid = key => idemRids.delete(key);
  /* 确认前 / 确认后是两份不同的请求体，必须各占一个请求号；同体重试才复用原号。 */
  const chunkKey = (chunk, acknowledged = false) => 'grid-submit:' + chunk.map(x => String(x.task_id)).sort().join(',')
    + (acknowledged ? ':ack' : '') + ':' + JSON.stringify(chunk);
  rows.forEach(r => R.set(r.task_id, {
    total: numOrNull(r.total_score),
    opinion: r.overall_opinion || '',
    recommendation: r.recommendation || r.overall_grade || r.cur_grade || '',
    grade: r.overall_grade || r.cur_grade || '',
    entry: null, totalInput: null, gradeTag: null, gradeHint: null, el: {}, rev: 0,
  }));

  /* "共 N 项 / 可编辑 X / 已提交 Y" 这三枚放在**卡片标题行右侧**（card 的 actions 位），
     卡片正文只留下面这一行档位统计——两行并一行的来历：统计上线后，这三枚若继续占正文第一行，
     卡片体里就多出一整行空白（2026-10-30 反馈）。 */
  const counts = h('div', { class: 'row card-counts' });
  /* 档位统计：每个档位下现有几份评分、其中几份还是草稿（没提交）。
     逐份按当前填写的总分定档（与"档位"列同一个判据 bandOf），随打分实时重算（paintBands）。
     空档位也写"0 份"：不写数字的话，看不出是"这个档没人"还是"这个数没算"。 */
  const bandStats = h('div', { class: 'band-stats' });
  const footHint = h('span', { class: 'sub' });
  const selHint = h('span', { class: 'sub' });
  const expiryTip = h('div', {});

  wrap.append(refCard(refs, totalScore));
  if (genericMode) wrap.append(note(recommendationMode
    ? '当前为定性评分。可在下方选择推荐意见并批量提交；定性明细从工作台读取并原样带回。'
    : '当前为指标评分。指标数值与明细请在「工作台」填写；现有批量提交接口不保存推荐意见，因此不在此提供可能被忽略的推荐意见提交。', 'info'));

  if (genericMode) {
    wrap.append(card(`${(d.template && d.template.name) || '评分汇总表'}（${responseModeLabel(d.response_mode)}）`,
      note(recommendationMode ? '推荐意见可在此补填或覆盖；定性明细从工作台读取并原样带回，提交仍执行原有一致性校验。' : '指标评分请在工作台逐项填写并提交。', 'info'),
      { sub: '批量提交按 50 项分片', actions: counts }));
  } else {
    wrap.append(card(`${(d.template && d.template.name) || '评分汇总表'}（满分 ${totalScore}）`, bandStats,
      { sub: '总分 0~' + totalScore + '', actions: counts }));
  }
  wrap.append(expiryTip);

  /* 排序取值一律走 R 里的实时状态：边打分边按分数排序时看到的就是当前填写情况 */
  const columns = [
    { title: '组内序号', width: '84px', mono: true, sortValue: r => r.group_seq, render: r => r.group_seq ?? '—' },
    { title: '评审对象名称', sortValue: r => r.title, render: r => h('div', {},
        h('div', { style: { fontWeight: '600', minWidth: '220px' } }, r.title),
        r.status === 'needs_recheck' ? note('材料已实质修改，需重新确认评分', 'danger') : null) },
    /* 本组可以比届次早收口：行上直接标出来，专家不必等点了提交才知道这一组已经关了 */
    { title: '状态', width: '118px', sortValue: r => TASK_ORDER[r.status] ?? 99,
      render: r => h('div', {}, cell('status', r, statusNode), r.expired ? tag(r.deadline_from_group ? '本组已截止' : '已截止', 'danger') : null) },
    { title: '当前有效分', width: '128px', mono: true, align: 'right', sortValue: r => r.cur_total, render: r => cell('cur', r, curNode) },
    { title: genericMode ? '评分录入' : `总分 (0~${totalScore})`, width: '128px', sortValue: r => (R.get(r.task_id) || {}).total, sortFirst: 'desc', render: r => cell('total', r, totalInput) },
    { title: '档位', width: '136px', sortValue: r => bandIndex((R.get(r.task_id) || {}).grade), render: r => cell('grade', r, gradeCell) },
    ...(recommendationMode ? [{ title: '推荐意见', width: '150px', sortValue: r => R.get(r.task_id)?.recommendation || '', render: r => cell('recommendation', r, recommendationNode) }] : []),
    { title: '总体意见', width: '86px', sortValue: r => ((R.get(r.task_id) || {}).opinion ? 1 : 0), render: r => cell('opinion', r, opinionNode) },
    { title: '操作', width: '232px', render: r => cell('ops', r, opsNode) },
  ];

  const tbl = table({ columns, rows, compact: true, className: 'score-grid', selectable: true, rowKey: 'task_id', sortable: true,
    empty: '当前届次没有分配给你的评审任务，请联系管理员确认任务分配',
    onSelect: () => paintSubmitSummary() });
  const submitSummary = h('span', { class: 'sub', 'aria-live': 'polite' }, '');

  /* 批量操作条：置于汇总表上方，与表格同卡片，勾选范围实时提示。
     截止后（本组或届次任一生效截止已过、且手里没有还开着的待评行）把保存/提交也置灰：
     否则专家点一下会逐条 409 弹一屏失败，不如事前就说明"已截止"。 */
  const noLiveOpen = !openList().some(r => !isExpired(r));
  const saveAllBtn = genericMode
    ? h('button', { class: 'btn', disabled: true, title: '指标/定性评分请在工作台逐项填写', onclick: saveAll }, '批量保存草稿')
    : h('button', { class: 'btn', disabled: noLiveOpen, title: noLiveOpen ? '评审已截止或无待评行，不可保存草稿' : '把勾选行（不勾=整页）存为草稿', onclick: saveAll }, '批量保存草稿');
  const submitAllBtn = h('button', { class: 'btn primary', disabled: noLiveOpen || !recommendationMode && genericMode, title: genericMode && !recommendationMode ? '指标评分请在工作台逐项提交' : (noLiveOpen ? '评审已截止或无待评行，不可提交' : '提交勾选行（不勾=整页）的推荐意见，按 50 项分片'), onclick: () => submitAll(false) }, '批量提交');
  const tools = h('div', { class: 'row', style: { flexWrap: 'wrap', marginBottom: '10px' } },
    saveAllBtn, submitAllBtn,
    h('button', { class: 'btn danger', disabled: isExpired(), title: isExpired() ? '已过评审截止时间，不可撤回' : '撤回勾选的已提交评分', onclick: withdrawBatch }, '批量撤回'),
    h('button', { class: 'btn', onclick: exportMine }, '导出评审对象清单'),
    selHint, submitSummary, footHint);
  /* 置灰不能只在开屏算一次：整页都已提交时进来是灰的，撤回一行后那行重新可编辑，
     按钮必须跟着恢复，否则专家只能整页刷新才能继续批量操作。paintCounts 在开屏与
     每次 syncRows 后都会跑，挂在这里是同一处状态出口。 */
  function paintToolState() {
    const closed = !openList().some(r => !isExpired(r));
    saveAllBtn.disabled = closed || genericMode || batchBusy;
    saveAllBtn.title = genericMode ? '指标/定性评分请在工作台逐项填写' : (closed ? '评审已截止或无待评行，不可保存草稿' : '把勾选行（不勾=整页）存为草稿');
    submitAllBtn.disabled = closed || batchBusy || (genericMode && !recommendationMode);
    submitAllBtn.title = genericMode && !recommendationMode ? '指标评分请在工作台逐项提交'
      : closed ? '评审已截止或无待评行，不可提交'
        : genericMode ? '提交勾选行（不勾=整页）的推荐意见，按 50 项分片' : '提交勾选行（不勾=整页）';
    paintSubmitSummary();
  }
  function paintSubmitSummary() {
    clear(selHint);
    const selected = (tbl.getSelected() || []).length;
    selHint.append(selected ? `已选 ${selected} 项` : '');
    const eligible = openList().filter(r => !isExpired(r));
    const scope = pickScope(eligible);
    const ready = scope.targets.filter(r => {
      const st = R.get(r.task_id);
      return recommendationMode ? !!st?.recommendation : st?.total !== null && st?.total !== undefined;
    }).length;
    const skipped = scope.targets.length - ready + scope.ignored;
    submitSummary.textContent = `已选 ${selected} · 可提交 ${eligible.length} · 本次提交 ${ready} · 跳过 ${skipped}`;
  }

  wrap.append(card('评审对象评分明细', h('div', {}, tools, tbl), { sub: '点表头可按该列排序（再点换向，第三次取消）' }));
  paintCounts();
  paintExpiry();

  /* 离开守卫：有未保存输入时，切路由/回退先问一句；取消则留在本页且不重渲染（分数还在内存里）。
     视图卸载后守卫自检 wrap.isConnected 自动失效并摘掉 beforeunload，不会拦到别的页面。 */
  const onBeforeUnload = e => { if (wrap.isConnected && dirty.size) { e.preventDefault(); e.returnValue = ''; } };
  const leaveGuard = async () => {
    if (!wrap.isConnected) { clearLeaveGuard(leaveGuard); window.removeEventListener('beforeunload', onBeforeUnload); return true; }
    if (!dirty.size) return true;
    return confirmBox({
      title: '还有未保存的评分',
      message: `汇总表里有 ${dirty.size} 项刚填的${genericMode ? '推荐意见' : '分数'}还没暂存或提交，离开本页会丢失。`,
      detail: '建议先点「批量保存草稿」或「批量提交」，再离开。',
      okText: '仍要离开（丢弃未保存）', danger: true,
    });
  };
  setLeaveGuard(leaveGuard);
  window.addEventListener('beforeunload', onBeforeUnload);

  return wrap;

  /* ---------------- 全部辅助函数（function 声明，可提升，无 TDZ） ---------------- */
  function isExpired(r) {
    if (r && r.expired === true) return true;
    if (d && d.expired === true) return true;
    const end = r?.deadline ? toTs(r.deadline) : batchEnd;
    return !!end && Date.now() > end;
  }
  function openList() { return rows.filter(r => !taskIsSubmitted(r.status)); }
  function labelOf(r) { return `${r.group_seq ? r.group_seq + ' ' : ''}${r.title}`; }

  /**
   * 批量操作范围（需求 v1.5 第 30 条）：
   *   未勾选            → 整页待提交行（默认＝全部）
   *   勾选了全部可行项   → 等同未勾选（全部），避免"全选后只提交子集"的反直觉
   *   只勾选了部分       → 仅处理被勾选的那些
   * 勾选里包含已提交/不可提交行时如实计入范围外，并在结果标题中说明。
   */
  function pickScope(list) {
    const sel = (tbl.getSelected() || []).map(String);
    if (!sel.length) return { targets: list, mode: '全部', picked: 0, ignored: 0 };
    const hit = list.filter(r => sel.includes(String(r.task_id)));
    if (hit.length === list.length) return { targets: list, mode: '全部', picked: sel.length, ignored: sel.length - hit.length };
    return { targets: hit, mode: `仅勾选 ${hit.length} 项`, picked: sel.length, ignored: sel.length - hit.length };
  }

  /** 行内单元格：同一容器复用于首渲染与撤回后的局部刷新 */
  function cell(key, r, build) {
    const st = R.get(r.task_id);
    if (!st.el[key]) st.el[key] = h('div');
    clear(st.el[key]);
    const v = build(r);
    st.el[key].append(v === null || v === undefined ? '—' : v);
    return st.el[key];
  }
  function statusNode(r) { return pill(TASK_LABEL[r.status] || r.status, TASK_CLS[r.status] || 'grey'); }
  function curNode(r) {
    if (genericMode) {
      if (!taskIsSubmitted(r.status)) return R.get(r.task_id)?.recommendation ? '草稿（未生效）' : '—';
      return r.cur_grade || R.get(r.task_id)?.recommendation || (r.cur_total !== null && r.cur_total !== undefined ? `${fmtN(r.cur_total)} 分` : '—');
    }
    if (r.cur_total === null || r.cur_total === undefined) return '—';
    /* 只显示最新分数，不带版本号："91 v4" 会让专家误以为自己打错了分。
       版本信息在撤回确认框里仍会说明，界面上不再占位。 */
    return h('div', {}, h('div', {}, fmtN(r.cur_total)), h('div', { class: 'sub' }, r.cur_grade || '—'));
  }
  function opinionNode(r) {
    return h('button', { class: 'btn sm ghost', disabled: saving.has(r.task_id), onclick: () => recommendationMode ? editRecommendation(r) : editOpinion(r) }, (R.get(r.task_id) || {}).opinion ? '已填写' : '填写');
  }
  function recommendationNode(r) {
    const value = R.get(r.task_id)?.recommendation;
    return h('button', { class: 'btn sm ghost', disabled: saving.has(r.task_id), onclick: () => editRecommendation(r) }, value || '选择');
  }
  function opsNode(r) {
    if (genericMode) {
      const closed = isExpired(r);
      const submitted = taskIsSubmitted(r.status);
      return h('div', { class: 'ops' },
        h('button', { class: 'btn sm primary', onclick: () => ctx.go('console', { task: r.task_id }) }, '工作台'),
        submitted ? h('button', { class: 'btn sm danger', disabled: closed, onclick: () => withdrawOne(r) }, '撤回') : null);
    }
    const closed = isExpired(r);
    const submitted = taskIsSubmitted(r.status);
    return h('div', { class: 'ops' },
      h('button', { class: 'btn sm', disabled: submitted, onclick: () => saveOne(r) }, '存草稿'),
      h('button', { class: 'btn sm ghost', onclick: () => ctx.go('console', { task: r.task_id }) }, '工作台'),
      /* 提交与撤回占同一槽位、同为 btn sm：未评完给「提交」，已提交给「撤回」，交互位置一致 */
      submitted
        ? h('button', {
          class: 'btn sm danger', disabled: closed,
          title: closed ? '已过评审截止时间，不可撤回' : '撤回本次评分，修改后可重新提交',
          onclick: () => withdrawOne(r) }, '撤回')
        : h('button', {
          class: 'btn sm primary', disabled: closed,
          title: closed ? '已过评审截止时间，不可提交' : '仅提交本项评分',
          onclick: () => submitOne(r) }, '提交'));
  }

  /** 单行提交：与批量提交走同一接口、同一"区分度确认后重提"通道，只是范围只有这一项 */
  async function submitOne(r) {
    if (taskIsSubmitted(r.status)) { toast('该任务已提交，如需修改请先点本行「撤回」', 'warn'); return; }
    if (isExpired(r)) { toast('已过评审截止时间，无法提交', 'warn'); return; }
    const st = R.get(r.task_id);
    if (!st || st.total === null || st.total === undefined) {
      toast(`请先填写「${labelOf(r)}」的总分（档位按分数自动判定）`, 'warn'); return;
    }
    if (saving.has(r.task_id)) return;
    saving.add(r.task_id);
    const revAtStart = new Map([[r.task_id, R.get(r.task_id)?.rev]]);
    const entry = entryOf(r);                 // 确认框与实际重提共用同一份发送快照
    const requestKey = acknowledged => `task-submit:${r.task_id}:${acknowledged ? 'ack' : 'initial'}:${JSON.stringify(entry)}`;
    let firstRequestKey = '';
    const send = async acknowledged => {
      const key = requestKey(acknowledged);
      if (!acknowledged) firstRequestKey = key;
      const out = await api.idem('/api/review/grid/submit', { entries: [entry], acknowledged },
        { headers: { 'X-Request-Id': ridOf(key) } });
      return { out, bad: (out.errors || [])[0] || null };
    };
    const done = res0 => {
      toastOk(`已提交「${labelOf(r)}」总分 ${fmtN(res0 && res0.total != null ? res0.total : st.total)}`);
      return syncRows([r], 'submit', revAtStart);
    };
    const failText = bad => {
      const vs = (bad.violations || []).map(v => v.message).filter(Boolean);
      return `${labelOf(r)}：` + (bad.error || '提交失败') + (vs.length ? `（${vs.join('；')}）` : '');
    };
    try {
      const first = await send(false);
      /* 只有后端明确 need_ack=true（区分度/档位这类"可确认后继续"的提示）才走确认框；
         截止已过、任务已被替换、参数非法等普通错误 need_ack 是 undefined，
         若一并进确认框，文案与真实原因不符，确认后重试照样失败。 */
      if (first.bad && first.bad.need_ack === true) {
        const vs = (first.bad.violations || []).map(v => v.message).filter(Boolean);
        const go = await confirmBox({
          title: '区分度提示', okText: '我确认无误，仍然提交', danger: true,
          message: `「${labelOf(r)}」总分 ${fmtN(st.total)} 触发 ${vs.length || 1} 条区分度提示。`,
          detail: (vs.join('；') || first.bad.error || '') + '（确认后仍可提交，本项提示随提交一并留痕）',
        });
        if (!go) return;
        dropRid(firstRequestKey);            // acknowledged:false 已明确返回，确认后重提必须换号
        const again = await send(true);
        if (again.bad) { toastErr(failText(again.bad)); return; }
        await done((again.out.results || [])[0]);
        dropRid(requestKey(true));
        return;
      }
      if (first.bad) { toastErr(failText(first.bad)); return; }
      await done((first.out.results || [])[0]);
      dropRid(firstRequestKey);
    } catch (e) { toastErr(e.message || '提交失败'); }
    finally { saving.delete(r.task_id); }
  }

  /** 撤回后仅重绘受影响行，不整页重载 */
  function repaintRow(r) {
    if (!R.get(r.task_id)) return;
    cell('status', r, statusNode);
    cell('cur', r, curNode);
    cell('total', r, totalInput);
    cell('grade', r, gradeCell);
    if (recommendationMode) cell('recommendation', r, recommendationNode);
    cell('opinion', r, opinionNode);
    cell('ops', r, opsNode);
    refreshTotal(r);
  }

  function paintCounts() {
    const open = openList();
    clear(counts);
    counts.append(tag(`共 ${rows.length} 项任务`), tag(`可编辑 ${open.length} 项`), tag(`已提交 ${rows.length - open.length} 项`));
    paintBands();
    clear(footHint);
    footHint.append(recommendationMode ? `已选推荐意见的可行 ${recommendationCount()} / ${open.length} 项（提交前读取工作台明细）`
      : genericMode ? '指标评分请在工作台逐项完成' : `已填总分的可行 ${completeCount()} / ${open.length} 项（档位随总分自动判定）`);
    paintToolState();
  }

  /**
   * 档位统计：每档现有几份评分，其中几份还是草稿（未提交）。
   * 口径分两种，因为"现有多少份评分"问的是已经落库的分：
   *   · 已提交/已重提 → 取**当前有效分** cur_total（提交后草稿就清了，draft 里的 total 是空的，
   *     只认 R.total 的话已交的分一份都数不到——本轮实测第一版就是这么数的）；
   *   · 未提交（含需重评）→ 取输入框里正在填的分数；没填就不进任何档（不是"0 分档"）。
   * 定档仍走 bandOf，与表格"档位"列同一个判据。只有草稿数 > 0 才出"其中 N 份草稿未提交"。
   */
  function bandScoreOf(r) {
    if (taskIsSubmitted(r.status)) return numOrNull(r.cur_total);
    const st = R.get(r.task_id);
    return st ? st.total : null;
  }

  function paintBands() {
    const stat = new Map(bands.map(b => [b.name, { n: 0, draft: 0 }]));
    for (const r of rows) {
      const b = bandOf(bandScoreOf(r));
      if (!b) continue;
      const s = stat.get(b.name);
      s.n += 1;
      if (!taskIsSubmitted(r.status)) s.draft += 1;
    }
    clear(bandStats);
    for (const b of bands) {
      const s = stat.get(b.name);
      const range = `${fmtN(b.min_total)}~${fmtN(b.max_total)}`;
      bandStats.append(h('span', {
        class: `band-chip${s.n ? '' : ' is-empty'}${s.draft ? ' has-draft' : ''}`,
        title: `${b.name}（${range} 分）：${s.n ? `现有 ${s.n} 份评分` : '暂无评分'}`
          + (s.draft ? `，其中 ${s.draft} 份为草稿未提交` : (s.n ? '，均已提交' : '')),
      },
        h('span', { class: 'band-name' }, b.name),
        h('span', { class: 'band-range' }, range),
        h('span', { class: 'band-n' }, `${s.n} 份`),
        s.draft ? h('span', { class: 'band-draft' }, `其中 ${s.draft} 份草稿未提交`) : null));
    }
  }
  function paintExpiry() {
    clear(expiryTip);
    if (isExpired()) expiryTip.append(note(`本届次评审已于 ${fmtDT((ctx.store.batches.find(b => b.id === batchId) || {}).review_end || d.batch?.review_end)} 截止，已提交评分不可撤回`, 'danger'));
  }

  function refCard(items, max) {
    if (!items || !items.length) return h('div');
    return h('div', { class: 'card', style: { background: 'var(--brand-50)', borderColor: 'var(--brand-100)' } },
      h('div', { class: 'card-hd' }, h('h3', {}, '评分参考维度'),
        h('span', { class: 'sub' }, '仅供评分参考，不分项打分')),
      h('div', { class: 'card-bd', style: { padding: '10px 14px' } },
        h('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fit,minmax(240px,1fr))', gap: '10px' } },
          ...items.map(it => {
            const w = Number(it.weight || 0);
            return h('div', { style: { background: '#fff', border: '1px solid var(--line)', borderRadius: 'var(--radius-s)', padding: '8px 10px' } },
              h('div', { style: { fontWeight: '700', fontSize: 'var(--fs-l)', color: 'var(--brand-700)' } }, `${it.code ? it.code + ' · ' : ''}${it.name}`),
              h('div', { class: 'sub' }, `参考占比 ${w > 0 ? Math.round(w * 100) + '%' : '—'} · 单项满分参考 ${it.max_score ?? '—'}`));
          })),
        h('div', { class: 'sub', style: { marginTop: '6px' } }, `每行只填总分（0 ~ ${max}）与总体意见；档位按总分自动判定`)));
  }

  function totalInput(r) {
    if (genericMode) return h('button', { class: 'btn sm primary', onclick: () => ctx.go('console', { task: r.task_id }) }, '工作台评分');
    const st = R.get(r.task_id);
    const ro = taskIsSubmitted(r.status);
    const inp = h('input', {
      type: 'number', min: 0, max: totalScore, step: '1',
      value: st.total === null || st.total === undefined ? '' : st.total, disabled: ro,
      title: `总分 0 ~ ${totalScore} 分（步进 1）`,
      style: { width: '100%', textAlign: 'right', fontSize: '16px', fontWeight: '700', color: 'var(--brand-700)', fontFamily: 'var(--mono)' },
      oninput: () => {
        if (inp.value === '') st.total = null;
        else { const n = Number(inp.value); st.total = Number.isFinite(n) ? clamp(n, 0, totalScore) : null; }
        if (Number(inp.value) > totalScore) {
          inp.value = String(totalScore);
          toast(`总分不能超过满分 ${totalScore}，已按满分计`, 'warn', 2600);
        }
        /* 档位由总分自动判定，不再提供下拉选择，也不因档位而限制可输入的分数 */
        const b = bandOf(st.total);
        st.grade = b ? b.name : '';
        st.rev += 1;
        dirty.add(r.task_id);
        refreshTotal(r);
      },
    });
    st.totalInput = inp;
    return inp;
  }

  /** 只读档位格：随总分实时变化，未打分/未落档都如实标注 */
  function gradeCell(r) {
    const st = R.get(r.task_id);
    const tagEl = h('span', { class: 'tag plain' }, '—');
    const hint = h('div', { class: 'sub', style: { marginTop: '2px' } });
    const box = h('div', {}, tagEl, hint);
    box.dataset.hint = '1';
    st.gradeTag = tagEl;
    st.gradeHint = hint;
    paintGrade(r);
    return box;
  }

  function paintGrade(r) {
    const st = R.get(r.task_id);
    if (genericMode) {
      if (st.gradeTag) { st.gradeTag.textContent = st.recommendation || r.cur_grade || '—'; st.gradeTag.className = `tag ${st.recommendation || r.cur_grade ? 'blue' : 'plain'}`; }
      if (st.gradeHint) st.gradeHint.textContent = responseModeLabel(d.response_mode);
      return;
    }
    const hasInput = st.total !== null && st.total !== undefined;
    /* 已提交的行，提交后草稿就清空了（输入框是空的）；这时档位要按**当前有效分**显示，
       否则会出现"当前有效分 91 优秀"旁边写着"未打分"这种自相矛盾（真点看到的口径打架），
       也和上面的档位统计对不上（统计把这份算进"优秀 3 份"，表里却说不打分）。 */
    const scoredBy = hasInput ? st.total : bandScoreOf(r);
    const b = bandOf(scoredBy);
    if (st.gradeTag) {
      st.gradeTag.textContent = b ? b.name : (hasInput ? '未落档' : '未打分');
      st.gradeTag.className = `tag ${b ? 'blue' : 'plain'}`;
    }
    if (st.gradeHint) {
      st.gradeHint.textContent = b ? `${fmtN(b.min_total)}~${fmtN(b.max_total)} 分`
        : (hasInput ? '不在任何分档区间内' : (taskIsSubmitted(r.status) ? '' : '填分后自动定档'));
    }
  }

  function refreshTotal(r) {
    const st = R.get(r.task_id);
    if (st.totalInput) {
      const b = bandOf(st.total);
      st.totalInput.title = st.total === null || st.total === undefined
        ? `总分 0 ~ ${totalScore} 分（步进 1）`
        : `当前 ${st.total} 分 · 自动档位「${b ? b.name : '未落档'}」`;
    }
    paintGrade(r);
    /* 边填分边改档位，档位统计必须跟着动（否则"优秀 2 份"还停在上一秒的填法上） */
    paintBands();
  }

  function bandOf(total) {
    if (total === null || total === undefined || Number.isNaN(Number(total))) return null;
    return bands.find(b => Number(total) >= Number(b.min_total) && Number(total) <= Number(b.max_total)) || null;
  }

  /** 档位排序用：按分档定义顺序给序号，未选/无匹配返回 -1（排序时空值恒排最后） */
  function bandIndex(name) {
    if (!name) return null;
    const i = bands.findIndex(b => b.name === name);
    return i < 0 ? null : i;
  }

  function completeCount() {
    if (recommendationMode) return recommendationCount();
    if (genericMode) return rows.filter(r => taskIsSubmitted(r.status)).length;
    return openList().filter(r => { const st = R.get(r.task_id); return st.total !== null && st.total !== undefined; }).length;
  }
  function recommendationCount() {
    return openList().filter(r => !!R.get(r.task_id)?.recommendation).length;
  }

  function draftOf(r) {
    const st = R.get(r.task_id);
    return { total_score: st.total === null || st.total === undefined ? null : Number(st.total), overall_opinion: st.opinion || '', overall_grade: st.grade || null };
  }
  function entryOf(r) {
    const st = R.get(r.task_id);
    return { task_id: r.task_id, total_score: Number(st.total), overall_opinion: st.opinion || '', overall_grade: st.grade || null };
  }

  function taskResponseSource(taskData) {
    const draft = taskData.draft || {};
    const current = taskData.current || null;
    const items = Array.isArray(draft.items) ? draft.items : Object.values(draft.items || {});
    const hasDraft = (draft.total_score !== null && draft.total_score !== undefined) || !!draft.overall_opinion
      || !!draft.overall_grade || !!draft.recommendation || items.length > 0;
    return hasDraft ? draft : (current || {});
  }

  /** 批量提交前读取工作台完整草稿/当前提交，避免汇总表缺少 items 时把明细覆盖为空。 */
  async function genericEntry(r) {
    const taskData = await api.get(`/api/review/task/${encodeURIComponent(r.task_id)}`);
    const source = taskResponseSource(taskData);
    const st = R.get(r.task_id);
    const local = st?.entry;
    const recommendation = local?.recommendation || source.recommendation || source.overall_grade || st?.recommendation || '';
    const items = Array.isArray(source.items) ? source.items : Object.values(source.items || {});
    return {
      task_id: r.task_id, total_score: null,
      overall_opinion: local?.overall_opinion ?? source.overall_opinion ?? '',
      overall_grade: recommendation || null, recommendation: recommendation || null,
      items, result: { ...(source.result || {}), recommendation: recommendation || null },
    };
  }

  async function editRecommendation(r) {
    if (!recommendationMode || taskIsSubmitted(r.status) || isExpired(r) || saving.has(r.task_id)) return;
    const st = R.get(r.task_id);
    saving.add(r.task_id);
    repaintRow(r);
    try {
      const taskData = await api.get(`/api/review/task/${encodeURIComponent(r.task_id)}`);
      const source = taskResponseSource(taskData);
      const current = st.recommendation || source.recommendation || source.overall_grade || '';
      const configured = taskData.recommendation_options || taskData.schema?.summary?.recommendation?.options || [];
      const options = [...new Set([...configured, ...(current ? [current] : [])])];
      formModal({
        title: `推荐意见 · ${r.group_seq ?? ''} ${r.title}`,
        intro: '只修改推荐意见与总体意见；定性指标明细沿用工作台当前草稿，不会被清空。',
        size: 'wide',
        fields: [
          { name: 'recommendation', label: '推荐意见', type: 'select', required: true, value: current,
            options: options.map(value => ({ value, label: value === 'recommend' ? '推荐' : value === 'not_recommend' ? '不推荐' : value })) },
          { name: 'overall_opinion', label: '总体评审意见', type: 'textarea', rows: 5, colspan: true,
            value: st.opinion || source.overall_opinion || '', placeholder: '结合材料给出评价依据' },
        ],
        submitText: '保存推荐意见',
        onSubmit: async v => {
          const entry = {
            task_id: r.task_id, total_score: null,
            overall_opinion: v.overall_opinion || '', overall_grade: v.recommendation, recommendation: v.recommendation,
            items: Array.isArray(source.items) ? source.items : Object.values(source.items || {}),
            result: { ...(source.result || {}), recommendation: v.recommendation },
          };
          await api.put(`/api/review/task/${encodeURIComponent(r.task_id)}/draft`, {
            draft: { ...entry, note: source.note },
          });
          st.recommendation = v.recommendation;
          st.grade = v.recommendation;
          st.opinion = v.overall_opinion || '';
          st.entry = entry;
          st.rev += 1;
          r.overall_grade = v.recommendation;
          r.overall_opinion = st.opinion;
          toastOk('推荐意见已暂存，可继续在工作台补充明细或直接批量提交');
          repaintRow(r);
          paintCounts();
        },
      });
    } catch (e) { toastErr(e.message || '推荐意见加载失败'); }
    finally { saving.delete(r.task_id); repaintRow(r); }
  }

  function editOpinion(r) {
    const st = R.get(r.task_id);
    const ro = taskIsSubmitted(r.status);
    formModal({
      title: `总体意见 · ${r.group_seq ?? ''} ${r.title}`,
      intro: ro ? '该任务已提交，撤回后方可修改' : '',
      fields: [
        { name: 'total', label: `总分（0~${totalScore}）`, type: 'number', min: 0, max: totalScore, step: '1', value: st.total, disabled: ro,
          hint: '档位由总分自动判定，无需选择' },
        { name: 'overall_opinion', label: '总体评审意见', type: 'textarea', rows: 6, colspan: true, value: st.opinion, disabled: ro, placeholder: '结合材料给出优点、不足与建议' },
      ],
      submitText: ro ? '关闭' : '保存到这个单元格',
      onSubmit: async v => {
        if (ro) { st.opinion = v.overall_opinion || st.opinion; return; }
        if (v.total !== null && v.total !== undefined && Number.isFinite(Number(v.total))) st.total = clamp(Number(v.total), 0, totalScore);
        else if (v.total === null) st.total = null;
        if (st.totalInput) st.totalInput.value = st.total === null || st.total === undefined ? '' : String(st.total);
        const b = bandOf(st.total);
        st.grade = b ? b.name : '';
        st.opinion = v.overall_opinion || '';
        st.rev += 1;
        const rev = st.rev;
        try { await api.put(`/api/review/task/${r.task_id}/draft`, { draft: draftOf(r) }); toastOk('总体意见已暂存'); if (st.rev === rev) dirty.delete(r.task_id); }
        catch (e) { toastErr(e.message || '暂存失败'); throw e; }
        refreshTotal(r);
      },
    });
  }

  /* ---------------- 批量动作 ---------------- */
  async function saveOne(r) {
    if (taskIsSubmitted(r.status)) { toast('已提交任务请先点本行「撤回」', 'warn'); return; }
    if (saving.has(r.task_id)) return;
    saving.add(r.task_id);
    const rev = R.get(r.task_id)?.rev;
    try {
      const out = await api.put(`/api/review/task/${r.task_id}/draft`, { draft: draftOf(r) });
      toastOk(`已暂存（${fmtDT(out.saved_at)}）`);
      if (R.get(r.task_id)?.rev === rev) dirty.delete(r.task_id);
    } catch (e) { toastErr(`${r.group_seq ?? ''} ${r.title}：` + (e.message || '暂存失败')); }
    finally { saving.delete(r.task_id); }
  }

  async function saveAll() {
    if (batchBusy) return;
    batchBusy = true;
    try {
      const scope = pickScope(openList().filter(r => !isExpired(r)));
      if (!scope.targets.length) { toast(scope.picked ? `勾选的 ${scope.picked} 项均不在可编辑范围` : '没有可编辑的任务', 'warn'); return; }
      const targets = scope.targets;
      const fails = [];
      let ok = 0;
      const host = resultModal(`批量保存草稿（${targets.length} 项 · ${scope.mode}）`, 'save');
      for (const r of targets) {
        const rev = R.get(r.task_id)?.rev;
        try { await api.put(`/api/review/task/${r.task_id}/draft`, { draft: draftOf(r) }); ok++; if (R.get(r.task_id)?.rev === rev) dirty.delete(r.task_id); }
        catch (e) { fails.push({ task_id: r.task_id, error: e.message || '保存失败' }); }
        host.set(Math.round((ok + fails.length) / targets.length * 100), `已处理 ${ok + fails.length} / ${targets.length}`);
      }
      host.show(fails, ok, [], false, []);
    } finally { batchBusy = false; }
  }

  async function submitAll(acknowledged) {
    if (batchBusy) return;
    batchBusy = true;
    paintToolState();
    try {
      if (genericMode && !recommendationMode) { toastErr('指标评分请在工作台逐项提交'); return; }
      const scope = pickScope(openList().filter(r => !isExpired(r)));
      if (!scope.targets.length) {
        toastErr(scope.picked ? `勾选的 ${scope.picked} 项均不在可提交范围（已提交或需先撤回），请改选或先撤回` : '没有可提交的任务');
        return;
      }
      const targets = scope.targets.filter(r => {
        const st = R.get(r.task_id);
        return recommendationMode ? !!st?.recommendation : st?.total !== null && st?.total !== undefined;
      });
      const unfilled = scope.targets.length - targets.length;
      if (!targets.length) { toastErr(`本次范围内有 ${scope.targets.length} 项，但均未填写${recommendationMode ? '推荐意见' : '总分'}`); return; }
      const errors = [], results = [];
      const host = resultModal(`批量提交${recommendationMode ? '推荐意见' : ''}（${targets.length} 项 · ${scope.mode}${unfilled ? ` · 跳过未填完 ${unfilled} 项` : ''}${scope.ignored ? ` · 范围外 ${scope.ignored} 项` : ''}）`, 'submit');
      let entries;
      if (recommendationMode) {
        entries = [];
        for (let i = 0; i < targets.length; i++) {
          const r = targets[i];
          try { entries.push(await genericEntry(r)); }
          catch (e) { errors.push({ task_id: r.task_id, error: `读取工作台明细失败：${e.message || '请重试'}` }); }
          host.set(Math.round((i + 1) / targets.length * 35), `读取工作台明细 ${i + 1} / ${targets.length}`);
        }
        if (!entries.length) { host.show(errors, 0, [], acknowledged, []); return; }
      } else entries = targets.map(entryOf);
      if (scope.mode === '全部' && entries.length >= 2) {
        const go = await confirmBox({
          title: '确认提交整页范围',
          message: `本次按整页可提交范围提交 ${entries.length} 项（已选 ${scope.picked} 项，可提交 ${scope.targets.length} 项，跳过 ${unfilled + scope.ignored} 项）。`,
          detail: recommendationMode ? '未勾选时默认处理当前页全部已选推荐意见的任务；定性明细取自工作台，服务端逐项校验。' : '未勾选时默认处理当前页全部可提交任务；只有确认后才会逐项提交。',
          okText: `确认提交 ${entries.length} 项`, danger: true,
        });
        if (!go) { host.close(); return; }
      }
      const revAtStart = new Map(targets.map(t => [t.task_id, R.get(t.task_id)?.rev]));
      let submitted = 0, done = 0;
      const usedKeys = [];
      let netBroke = false;
      for (let i = 0; i < entries.length; i += 50) {
        const chunk = entries.slice(i, i + 50);
        const ridKey = chunkKey(chunk, !!acknowledged);
        usedKeys.push(ridKey);
        try {
          const out = await api.idem('/api/review/grid/submit', { entries: chunk, acknowledged: !!acknowledged },
            { headers: { 'X-Request-Id': ridOf(ridKey) } });
          errors.push(...(out.errors || []));
          results.push(...(out.results || []));
          submitted += Number(out.submitted || 0) || 0;
        } catch (e) {
          netBroke = true;
          errors.push(...chunk.map(x => ({ task_id: x.task_id, entry: x, error: `本片请求结果未知：${e.message || '网络异常'}，请刷新核对` })));
          break;
        }
        done += chunk.length;
        host.set(35 + Math.round(done / entries.length * 65), `已处理 ${done} / ${entries.length}`);
      }
      host.show(errors, submitted, results, acknowledged, entries);
      await syncRows(targets, 'submit', revAtStart);
      if (!netBroke) usedKeys.forEach(dropRid);
      for (const r of targets) if (!errors.some(e => e.task_id === r.task_id)) dirty.delete(r.task_id);
    } finally { batchBusy = false; paintToolState(); }
  }

  /** 导出本人全部被派发评审对象（含已提交分与待填空列），供离线整理后回填 */
  async function exportMine() {
    if (exporting) return;
    exporting = true;
    try { await api.download('/api/export/my-projects', { batch_id: batchId }); toastOk('清单已导出'); }
    catch (e) { toastErr(e.message || '导出失败'); }
    finally { exporting = false; }
  }

  /* ---------------- 撤回已提交评分（单个 / 批量，后端无批量接口，逐条调用） ---------------- */
  async function withdrawOne(r) {
    if (!taskIsSubmitted(r.status)) { toast('该任务当前未提交，无需撤回', 'warn'); return; }
    if (isExpired(r)) { toast('已过评审截止时间，无法撤回', 'err'); return; }
    if (saving.has(r.task_id)) return;
    saving.add(r.task_id);
    const go = await confirmBox({
      title: '撤回已提交评分',
      message: `撤回「${labelOf(r)}」第 v${r.cur_ver ?? ''} 版评分（总分 ${fmtN(r.cur_total)} · ${r.cur_grade || '未设档位'}）？`,
      detail: '撤回后该评审对象评分暂失效，可修改后重新提交，历史版本保留。',
      okText: '确认撤回', danger: true,
    });
    if (!go) { saving.delete(r.task_id); return; }
    const revAtStart = new Map([[r.task_id, R.get(r.task_id)?.rev]]);
    const ridKey = `withdraw:${r.task_id}`;
    try {
      const out = await api.idem(`/api/review/task/${r.task_id}/withdraw`, { reason: WITHDRAW_REASON },
        { headers: { 'X-Request-Id': ridOf(ridKey) } });
      toastOk(`已撤回第 v${out && out.ver_no ? out.ver_no : r.cur_ver ?? ''} 版评分，分值已恢复到草稿`);
      dirty.delete(r.task_id);
    } catch (e) { toastErr(`${labelOf(r)}：` + (e.message || '撤回失败')); return; }
    finally { saving.delete(r.task_id); }
    await syncRows([r], 'withdraw', revAtStart);
    dropRid(ridKey);
  }

  async function withdrawBatch() {
    if (batchBusy) return;
    batchBusy = true;
    try {
      if (isExpired()) { toast('已过评审截止时间，无法撤回', 'err'); return; }
      const picked = rows.filter(r => tbl.getSelected().some(id => String(id) === String(r.task_id)));
      if (!picked.length) { toast('请先勾选要撤回的已提交任务', 'warn'); return; }
      const targets = picked.filter(r => taskIsSubmitted(r.status));
      const skipped = picked.length - targets.length;
      if (!targets.length) { toast(`所选 ${picked.length} 项均未提交，无需撤回`, 'warn'); return; }
      const go = await confirmBox({
        title: '批量撤回已提交评分',
        message: `逐条撤回所选 ${targets.length} 项已提交评分${skipped ? `（另跳过 ${skipped} 项未提交任务）` : ''}？`,
        detail: '撤回后这些评审对象评分暂失效，可修改后重新提交，历史版本保留。',
        okText: `确认撤回 ${targets.length} 项`, danger: true,
      });
      if (!go) return;
      const host = resultModal(`批量撤回（${targets.length} 项${skipped ? ` · 跳过未提交 ${skipped} 项` : ''}）`, 'withdraw');
      const fails = [], results = [];
      const revAtStart = new Map(targets.map(t => [t.task_id, R.get(t.task_id)?.rev]));
      let ok = 0;
      const usedKeys = [];
      for (const r of targets) {
        const total = r.cur_total, ver = r.cur_ver;
        const ridKey = `withdraw:${r.task_id}`;
        usedKeys.push(ridKey);
        try {
          const out = await api.idem(`/api/review/task/${r.task_id}/withdraw`, { reason: WITHDRAW_REASON },
            { headers: { 'X-Request-Id': ridOf(ridKey) } });
          ok++;
          dirty.delete(r.task_id);
          results.push({ task_id: r.task_id, total, ver_no: (out && out.ver_no) || ver });
        } catch (e) {
          fails.push({ task_id: r.task_id, error: e.message || '撤回失败' });
        }
        host.set(Math.round((ok + fails.length) / targets.length * 100), `已处理 ${ok + fails.length} / ${targets.length}`);
      }
      toastOk(`撤回完成：成功 ${ok} 项，失败 ${fails.length} 项`);
      await syncRows(targets, 'withdraw', revAtStart);
      /* 全部成功才销号；有失败时保留已成功项的号，重试时按原号回放，不会把已撤回项再报一次错 */
      if (!fails.length) usedKeys.forEach(dropRid);
    } finally { batchBusy = false; }
  }

  /** 撤回成功后先就地乐观更新，再用一次汇总表读取校准服务端草稿 */
  function optimisticWithdraw(r) {
    const st = R.get(r.task_id);
    const keepTotal = r.cur_total, keepGrade = r.cur_grade;
    r.status = 'in_progress';
    r.cur_total = null; r.cur_ver = null; r.cur_grade = null;
    r.total_score = numOrNull(keepTotal); r.overall_grade = keepGrade || '';
    if (st) {
      st.total = numOrNull(keepTotal);
      const b = bandOf(st.total);
      st.grade = b ? b.name : (keepGrade || '');
    }
    repaintRow(r);
  }

  async function syncRows(targets, mode = 'withdraw', revBefore = null) {
    /* C-04：批量提交期间输入框仍可编辑，而 syncRows 会拿服务端返回的草稿值回填整行。
       版本快照必须由**动作开始前**传进来（批量循环可能跑好几秒）；没传时按此刻兜底。
       回来时若 rev 已经变了，说明用户在等待期间又改过，就只同步状态/当前有效分，
       不拿旧快照把新输入抹掉。 */
    const revAtStart = revBefore || new Map(targets.map(t => [t.task_id, R.get(t.task_id)?.rev]));
    /* 只有撤回才先把行乐观改成"进行中"；提交成功后的重读不应把行先改成未提交，
       否则这次 GET 失败时，界面上刚交掉的分会显示成"无有效分"。 */
    if (mode === 'withdraw') targets.forEach(optimisticWithdraw);
    let latest = null;
    try { latest = await api.get('/api/review/grid', { batch_id: batchId }); }
    catch (e) {
      toastErr(e.message || '汇总表刷新失败，可手动重试');
      if (mode === 'submit') toast('提交已成功，但列表未刷新，请点「刷新汇总表」确认', 'warn', 3600);
    }
    if (latest && latest.rows) {
      latest.rows.forEach(nr => {
        if (!targets.some(t => String(t.task_id) === String(nr.task_id))) return;
        const old = rows.find(x => String(x.task_id) === String(nr.task_id));
        if (!old) return;
        Object.keys(nr).forEach(k => { old[k] = nr[k]; });
        const st = R.get(old.task_id);
        const touched = revAtStart.get(old.task_id) !== (st ? st.rev : undefined);
        /* 已提交行以服务端为准（本地输入已不属于有效分）；仍是可编辑行且用户改过，则保留本地值。 */
        if (st && (!touched || taskIsSubmitted(old.status))) {
          st.total = numOrNull(old.total_score);
          st.opinion = old.overall_opinion || '';
          st.grade = old.overall_grade || old.cur_grade || '';
          if (recommendationMode) {
            st.recommendation = old.overall_grade || old.cur_grade || '';
            st.entry = null;
          }
        }
        repaintRow(old);
      });
    }
    paintCounts();
    paintExpiry();
    ctx.syncPending();
  }

  /* 结果弹层：显示失败明细与区分度确认重试 */
  function resultModal(titleText, mode) {
    const body = h('div', {}, h('div', { class: 'skel' }));
    const ft = h('div', { class: 'row end' });
    const dlg = modal({ title: titleText, size: 'wide', body, footer: ft });
    const bar = h('div', { class: 'bar' }, h('i', { style: { width: '0%' } }));
    const prog = h('div', { class: 'sub' });

    function fill(fails, okCount, results, acknowledged, entries) {
      clear(ft);
      body.append(h('div', { class: 'row' }, tag(`成功 ${okCount} 项`, 'ok'), tag(`失败 ${fails.length} 项`, fails.length ? 'danger' : 'plain')));
      if (results.length) {
        body.append(h('div', { style: { marginTop: '10px' } }, h('b', {}, mode === 'withdraw' ? '已撤回（分值已恢复到草稿）' : '已提交'),
          table({ compact: true, columns: [
            { title: '任务', render: x => rowTitle(x.task_id) },
            { title: recommendationMode ? '推荐意见' : '总分', mono: true, align: 'right', render: x => recommendationMode ? (R.get(x.task_id)?.recommendation || '—') : fmtN(x.total) },
            { title: '版本', render: x => 'v' + x.ver_no },
            { title: '提示', render: x => mode === 'withdraw' ? pill(`第 v${x.ver_no} 版已失效`, 'grey')
              : ((x.warnings || []).length ? pill(`${(x.warnings || []).length} 条区分度提示`, 'warn') : pill('校验通过', 'ok')) },
          ], rows: results })));
      }
      if (fails.length) {
        const failCols = [
          { title: '任务', render: x => rowTitle(x.task_id) },
          mode === 'withdraw'
            ? { title: '结果', width: '90px', render: () => pill('未执行', 'grey') }
            : { title: '级别', width: '90px', render: x => x.need_ack ? pill('需确认', 'warn') : pill('阻断', 'danger') },
          { title: '原因', render: x => x.error || '—' },
        ];
        if (mode !== 'withdraw') failCols.push({ title: '明细', render: x => (x.violations || []).map(v => v.message).filter(Boolean).join('；') || '—' });
        body.append(h('div', { style: { marginTop: '10px' } }, h('b', {}, mode === 'withdraw' ? '撤回未成功' : '未通过原因'),
          note(mode === 'withdraw' ? '失败项保持原提交状态不变' : '阻断项需调整分值'),
          table({ compact: true, columns: failCols, rows: fails })));
        const ackItems = fails.filter(x => x.need_ack);
        if (ackItems.length && !acknowledged && mode === 'submit') {
          const retryEntries = (entries || []).filter(e => ackItems.some(x => x.task_id === e.task_id));
          ft.append(h('button', { class: 'btn primary', onclick: async () => {
            ft.querySelectorAll('button').forEach(b => { b.disabled = true; });
            try {
              const retryErrors = [], retryResults = [];
              let retryOk = 0;
              const usedKeys = [];
              for (let i = 0; i < retryEntries.length; i += 50) {
                const chunk = retryEntries.slice(i, i + 50);
                const ridKey = chunkKey(chunk, true);
                usedKeys.push(ridKey);
                const out2 = await api.idem('/api/review/grid/submit', { entries: chunk, acknowledged: true },
                  { headers: { 'X-Request-Id': ridOf(ridKey) } });
                retryErrors.push(...(out2.errors || []));
                retryResults.push(...(out2.results || []));
                retryOk += Number(out2.submitted || 0) || 0;
              }
              const failedIds = new Set(retryErrors.map(e => String(e.task_id)));
              const okRows = retryEntries.filter(e => !failedIds.has(String(e.task_id)));
              await syncRows(okRows, 'submit');
              usedKeys.forEach(dropRid);
              okRows.forEach(e => dirty.delete(e.task_id));
              clear(body);
              fill(retryErrors, retryOk, retryResults, true, []);
              toastOk(`已确认提交 ${retryOk} 项`);
            } catch (e) { toastErr(e.message || '确认提交失败'); ft.querySelectorAll('button').forEach(b => { b.disabled = false; }); }
          } }, `我确认无误，仍然提交 ${ackItems.length} 项`));
        }
        const retryable = fails.filter(x => !x.need_ack && (x.entry || (entries || []).find(e => e.task_id === x.task_id)));
        if (retryable.length && mode === 'submit') {
          ft.append(h('button', { class: 'btn', onclick: async () => {
            ft.querySelectorAll('button').forEach(b => { b.disabled = true; });
            const retryEntries = retryable.map(x => x.entry || entries.find(e => e.task_id === x.task_id));
            const retryErrors = fails.filter(x => !retryable.includes(x)), retryResults = [];
            const usedKeys = [];
            let retryOk = 0;
            try {
              for (let i = 0; i < retryEntries.length; i += 50) {
                const chunk = retryEntries.slice(i, i + 50);
                const ridKey = chunkKey(chunk, !!acknowledged);
                usedKeys.push(ridKey);
                try {
                  const out2 = await api.idem('/api/review/grid/submit', { entries: chunk, acknowledged: !!acknowledged },
                    { headers: { 'X-Request-Id': ridOf(ridKey) } });
                  retryErrors.push(...(out2.errors || []));
                  retryResults.push(...(out2.results || []));
                  retryOk += Number(out2.submitted || 0) || 0;
                } catch (e) {
                  retryErrors.push(...chunk.map(entry => ({ task_id: entry.task_id, entry, error: `本片请求结果未知：${e.message || '网络异常'}` })));
                }
              }
              const failedIds = new Set(retryErrors.map(e => String(e.task_id)));
              const okEntries = retryEntries.filter(e => !failedIds.has(String(e.task_id)));
              const okRows = okEntries.map(e => rows.find(r => r.task_id === e.task_id)).filter(Boolean);
              if (okRows.length) await syncRows(okRows, 'submit');
              if (!retryErrors.some(x => String(x.error || '').includes('结果未知'))) usedKeys.forEach(dropRid);
              okEntries.forEach(e => dirty.delete(e.task_id));
              clear(body);
              fill(retryErrors, retryOk, retryResults, acknowledged, retryEntries);
            } finally { ft.querySelectorAll('button').forEach(b => { b.disabled = false; }); }
          } }, `重试失败项 ${retryable.length} 项`));
        }
      }
      if (mode === 'submit' || mode === 'withdraw') ft.append(h('button', { class: 'btn', onclick: async () => {
        /* 刷新汇总表等于离开本页，必须先过 dirty 守卫：取消就留在结果弹层，分数还在内存里 */
        if (!await leaveGuard()) return;
        dlg.close(); ctx.reload();
      } }, '刷新汇总表'));
      ft.append(h('button', { class: 'btn', onclick: () => dlg.close() }, '关闭'));
    }

    return {
      close: dlg.close,
      set(pctVal, text) {
        bar.firstChild.style.width = pctVal + '%';
        prog.textContent = text;
        if (!bar.parentNode) body.append(bar, prog);
      },
      show(fails, okCount, results, acknowledged, entries) {
        clear(body);
        fill(fails || [], okCount || 0, Array.isArray(results) ? results : [], !!acknowledged, entries || []);
      },
    };
  }

  function rowTitle(taskId) {
    const r = rows.find(x => x.task_id === taskId);
    return r ? `${r.group_seq ?? ''} ${r.title}` : taskId;
  }
}
