/** 导出中心：评审全过程与结果的 Excel / zip 出表 */
import { api } from '../api.js';
import { h, card, note, pill, toast, toastErr, confirmBox, modal } from '../ui.js';
import { strategyLabel } from '../domain.js';
import { loadReviewSchema } from '../review-schema.js';

export const title = '导出中心';

/**
 * 导出前的「当前汇总不是最新」提醒（2026-10-20 决定：不做锁定即冻结打分，改为允许撤回 + 落后提醒）。
 *
 * 差异的个数、名次挪动、新增/消失的项数**一律由服务端算**（server/services/summary.mjs 的 exportGuard），
 * 界面只负责把那句带数字的人话摆出来：两处各数一遍迟早和导出文件里的数字对不上账。
 * 需求方要的是"提醒"而不是拦死，所以这里两个动作都得能用：
 *   · 先生成新快照再导 —— 跳到评分汇总页生成（本次导出不发）
 *   · 仍按当前这份导 —— 照常下载，用户已经知道它与实际不一致
 * 不落后时一声不响（导出中心本来就有三条一键出表，多加一次确认只会让人以为出了错）。
 *
 * @param ctx  视图上下文（要 ctx.go 跳页）
 * @param q    导出参数（batch_id / snapshot_id / group_id）
 * @param opt  { intro: 这次要导的是什么 }
 * @returns {Promise<boolean>} true = 可以继续导出
 */
export async function confirmStaleExport(ctx, q, { intro = '' } = {}) {
  let guard = null;
  try { guard = await api.get('/api/summary/export-guard', q); }
  catch (e) {
    /* 判定接口挂了不能把导出一起挡死，但必须说清"这次没人核对过一致性"——
       静默放行才是这类提醒最坏的失效方式。 */
    return confirmBox({ title: '无法确认汇总是否为最新', okText: '仍要导出', danger: true,
      message: `落后判定没跑成：${e.message}`,
      detail: '系统当前无法确认这份汇总与实际数据是否一致。可以先导出，但建议到「评分汇总」刷新后重新生成快照再导一次。' });
  }
  if (!guard || (guard.level !== 'warn' && guard.level !== 'error')) return true;
  const regen = q.snapshot_id ? '先生成新快照再导' : '先去看汇总页';
  return new Promise(resolve => {
    /* Esc / 点遮罩走 modal 的 onClose，也会到这里；按钮会先 done 再 close，
       所以结算必须只认第一个定值的一方，否则"仍按当前导"会被 onClose 抢成取消。 */
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const m = modal({
      title: guard.level === 'error' ? '这份快照不是本次导出的范围' : '当前汇总不是最新',
      onClose: () => done(false),
      body: h('div', {},
        intro ? h('p', { class: 'modal-msg' }, intro) : null,
        h('div', { class: 'note' }, guard.message || '这份快照与当前数据不一致。'),
        guard.scope_note ? h('div', { class: 'sub', style: { marginTop: '6px' } }, guard.scope_note) : null,
        h('div', { class: 'sub', style: { marginTop: '8px' }, },
          '两条路都能走：先生成新快照再导（汇总与实际一致），或确认就按当前这份导（结果会与实际有出入，请自行留好说明）。')),
      footer: h('div', { class: 'row end' },
        h('button', { class: 'btn', onclick: () => { done(false); m.close(); } }, '取消'),
        h('button', { class: 'btn', onclick: () => { done(false); m.close(); ctx.go('summary'); } }, regen),
        h('button', { class: 'btn primary', onclick: () => { done(true); m.close(); } }, '仍按当前这份导出')),
    });
  });
}

export async function render(ctx) {
  const wrap = h('div');
  if (!ctx.store.batchId) { wrap.append(note('尚未选择届次', 'warn')); return wrap; }
  const batchId = ctx.store.batchId;
  const batch = (ctx.store.batches || []).find(b => b.id === batchId);
  let objectLabel = '评审对象';
  try { objectLabel = (await loadReviewSchema(batchId)).labels?.object || objectLabel; }
  catch (e) { toastErr(e.message); }

  const state = { snapshot_id: '', expert_id: '', current_only: true };
  /* 导出在途闸：XLSX 生成是主线程同步的，连点几次会把同一份工作簿重复生成多遍。
     按钮态要跟着**被点的那一个**走：原先 paint 取的是集合里第一个按钮，
     于是"点 A、亮 B"，用户看到的"生成中…"根本不在自己按的那颗上；
     而没登记进集合的按钮（清单/模板/过程稿）在导出期间照样可点，点了被 `if (exporting) return`
     静默吞掉——像界面坏了。 */
  let exporting = false;
  const exportButtons = new Set();
  const regExport = button => {
    if (button && !button.dataset.baseLabel) button.dataset.baseLabel = button.textContent || '导出';
    exportButtons.add(button);
    return button;
  };
  const paintExportButtons = active => {
    for (const button of exportButtons) {
      if (!button) continue;
      /* 快览卡片每次刷新都会重建按钮，页面里已经不存在的按钮要从集合里退掉，
         否则这个集合只会越攒越多（每次都遍历一堆游离节点）。 */
      if (!button.isConnected) { exportButtons.delete(button); continue; }
      button.disabled = !!active;
      button.textContent = button === active ? '生成中…' : (button.dataset.baseLabel || '导出');
    }
  };

  wrap.append(note(h('div', {},
    h('b', {}, `当前届次：${batch ? `${batch.year} · ${batch.name}` : batchId}`))));

  const templateCard = card(`导入用${objectLabel}模板`, h('div', {},
    h('div', { class: 'sub', style: { marginBottom: '10px' } }, '按当前评审类型配置的模板表头填写后导入'),
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: e => dl('/api/export/import-template', { batch_id: batchId }, e.currentTarget) }, '下载配置导入模板'),
      h('button', { class: 'btn', onclick: () => ctx.go('projects') }, `前往${objectLabel}导入`))));

  if (batch && batch.review_type_code !== 'teaching_award') {
    const genericSnap = h('select', { 'aria-label': '选择汇总快照' }, h('option', { value: '' }, '请选择汇总快照'));
    wrap.append(card(`${objectLabel}评审导出`, h('div', { class: 'col', style: { gap: '10px' } },
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: e => dl('/api/export/generic-projects', { batch_id: batchId }, e.currentTarget) }, `导出${objectLabel}清单`),
        h('button', { class: 'btn primary', onclick: e => {
          if (!genericSnap.value) { toast('请先选择汇总快照', 'warn'); return; }
          snapshotExport('/api/export/generic-result', { batch_id: batchId, snapshot_id: genericSnap.value }, '按所选汇总快照导出通用结果。', e.currentTarget);
        } }, `导出${objectLabel}汇总结果`)),
      h('div', { class: 'field export-snapshot-field' }, h('label', { for: 'generic-snapshot' }, '汇总快照'),
        h('div', { class: 'row' }, genericSnap,
          h('button', { class: 'btn sm ghost', onclick: () => ctx.go('summary') }, '前往评分汇总生成快照')))),
      { sub: '列与结果按当前评审类型配置生成；不提供旧版汇总表、合并导入和手工评审对象入口' }), templateCard);
    genericSnap.id = 'generic-snapshot';
    try {
      const d = await api.get(`/api/summary/snapshots/${batchId}`);
      genericSnap.replaceChildren(h('option', { value: '' }, '请选择汇总快照'),
        ...(d.snapshots || []).map(s => h('option', { value: s.id }, `第 ${s.seq_no} 次快照 · ${strategyLabel(s.strategy)}${s.locked ? ' · 已锁定' : ''}`)));
    } catch (e) { toastErr(e.message); }
    return wrap;
  }

  /* ---- 顶部：一键导出（全部评完时只此一步） + 实时过程稿 ---- */
  const quick = h('div');
  wrap.append(quick);
  loadQuick();
  async function loadQuick() {
    let d = null;
    try { d = await api.get('/api/summary/live', { batch_id: batchId }); }
    catch (e) { quick.append(note(`评审进度读取失败：${e.message}`, 'warn')); return; }
    const s = d.stats || {};
    const body = h('div', {},
      h('div', { class: 'row' },
        s.complete
          ? h('button', { class: 'btn lg primary', onclick: e => finalExport(e.currentTarget) }, '一键导出评审结果')
          : h('button', { class: 'btn lg', onclick: e => dl('/api/export/live-scores', { batch_id: batchId }, e.currentTarget) }, '导出实时评分过程稿'),
        h('span', { class: 'sub' }, s.complete
          ? `全部 ${s.tasks_expected} 条评分均已提交：一个工作簿三张表——实时评分（含所在分组、组内排名与总排名，已按分组聚段、组内分数从高到低排好）、评分明细与意见、说明，无需再选快照。`
          : `已提交 ${s.tasks_submitted}/${s.tasks_expected} 条，${s.unfinished_projects} 项评审对象仍有评委未提交：过程稿可现在导，文件的「说明」页会写明"未评完、仅供过程参考"。`)),
      h('div', { class: 'row mt4' },
        s.complete ? pill('已全部评完', 'ok') : pill(`未评完 ${s.tasks_submitted}/${s.tasks_expected}`, 'warn'),
        h('button', { class: 'btn sm ghost', onclick: () => ctx.go('summary') }, '查看实时评分表'),
        s.complete ? null : h('button', { class: 'btn sm ghost', onclick: () => ctx.go('dashboard') }, '催办未提交专家')));
    quick.append(card(s.complete ? '一键导出评审结果' : '实时评分（评审过程稿）', body,
      { sub: s.complete ? '评审已收尾，出表不用再挑口径' : '不必等专家评完，随时可看可导' }));
  }

  async function finalExport(button) {
    if (!await confirmBox({ title: '一键导出评审结果', okText: '导出',
      message: '将按当前全部有效提交导出一个工作簿：实时评分（含所在分组、组内排名与总排名）/ 评分明细与意见 / 说明。',
      detail: '导出前服务端会再次核对是否全部评完；未评完会被拒绝并列出还差哪位评委。' })) return;
    /* 允许撤回打分之后，"已生成的那份汇总"随时可能落后：这里由服务端判一次并说清差多少项 */
    if (!await confirmStaleExport(ctx, { batch_id: batchId },
      { intro: '本次按当前实时有效分导出（不读快照）。' })) return;
    dl('/api/export/final', { batch_id: batchId }, button);
  }

  /* ---- 快照选择器（得分表 / 排名表 / 明细共用） ---- */
  const snapSel = h('select', { style: { width: '320px' }, onchange: e => { state.snapshot_id = e.target.value; } },
    h('option', { value: '' }, '实时（不使用快照）'));
  const snapHint = h('span', { class: 'sub' }, '快照加载中…');
  snapSel.disabled = true;
  const snapshotRetry = h('button', { class: 'btn sm ghost', hidden: true, onclick: () => loadSnapshots() }, '重试快照');
  snapHint.append(h('button', { class: 'btn sm ghost', onclick: () => ctx.go('summary') }, '前往评分汇总生成快照'), snapshotRetry);

  loadSnapshots();
  async function loadSnapshots() {
    snapshotRetry.hidden = true;
    snapHint.firstChild.textContent = '快照加载中…';
    try {
      const { snapshots = [] } = await api.get(`/api/summary/snapshots/${batchId}`);
      /* 下拉里就标出"这份还是不是实际"：数字来自服务端的落后判定（每份快照的 staleness 字段），
         挑快照的人最不该事后才发现自己挑的是一份落后的汇总 */
      const mark = s => {
        const st = s.staleness;
        if (!st) return '';
        if (!st.stale) return ' · 与实际一致';
        const n = (st.changed || 0) + (st.rank_changed || 0) + (st.added || 0) + (st.removed || 0);
        return ` · 已落后（${n} 项与实际不符）`;
      };
      snapSel.replaceChildren(h('option', { value: '' }, '实时（不使用快照）'),
        ...snapshots.map(s => h('option', { value: s.id }, `第 ${s.seq_no} 次快照 · ${s.strategy ? strategyLabel(s.strategy) : '未记策略'} · ${fmtShort(s.calc_at)}${s.locked ? ' · 已锁定' : ''}${mark(s)}`)));
      snapSel.disabled = false;
      const staleCount = snapshots.filter(s => s.staleness?.stale).length;
      snapHint.firstChild.textContent = snapshots.length
        ? `共 ${snapshots.length} 个快照可选${staleCount ? `，其中 ${staleCount} 个已与当前数据不一致` : ''}`
        : '本届次尚无快照';
    } catch (e) {
      toastErr(e.message);
      /* 快照接口失败不能连实时导出一起锁死；恢复实时项，并在原位置提供重试。 */
      if (!snapSel.querySelector('option[value=""]')) {
        snapSel.replaceChildren(h('option', { value: '' }, '实时（不使用快照）'));
      }
      state.snapshot_id = ''; snapSel.value = ''; snapSel.disabled = false;
      snapHint.firstChild.textContent = '快照读取失败，当前可按实时选项导出';
      snapshotRetry.hidden = false;
    }
  }

  /* ---- 专家选择器（评分明细过滤） ---- */
  const expertSel = h('select', { style: { width: '260px' }, onchange: e => { state.expert_id = e.target.value; } },
    h('option', { value: '' }, '全部专家'));
  loadExperts();
  async function loadExperts() {
    try {
      const { experts = [] } = await api.get('/api/experts', { batch_id: batchId, size: 200 });
      expertSel.replaceChildren(h('option', { value: '' }, '全部专家'),
        ...experts.map(x => h('option', { value: x.id }, `${x.name}（${x.login_name}）`)));
    } catch (e) { toastErr(e.message); }
  }

  /* ---- 版本范围开关（材料打包） ---- */
  const packSwitch = h('div', { class: 'btn-group' },
    h('button', { class: 'btn sm on', onclick: ev => setRange(true, ev.target) }, '仅当前版本'),
    h('button', { class: 'btn sm', onclick: ev => setRange(false, ev.target) }, '含全部历史版本'));
  function setRange(onlyCurrent, btn) {
    state.current_only = onlyCurrent;
    [...packSwitch.children].forEach(b => b.classList.toggle('on', b === btn));
  }

  wrap.append(card('出表口径', h('div', { class: 'form-grid' },
    h('div', { class: 'field' }, h('label', {}, '汇总快照（得分表 / 排名表 / 评分明细）'), snapSel, snapHint),
    h('div', { class: 'field' }, h('label', {}, '专家范围（评分明细与意见）'), expertSel,
      h('div', { class: 'sub' }, '留空 = 全部专家')))));

  /* ---- 结果类 ---- */
  /* 三条按快照出表的通道，导出前先让服务端判一次"这份快照还是不是实际"：
     落后就把具体数字摊开（几项成绩变了、几项被撤回未重交），并给两条都能点的路。 */
  async function snapshotExport(path, q, intro, button) {
    if (!await confirmStaleExport(ctx, q, { intro })) return;
    dl(path, q, button);
  }
  wrap.append(card('评审结果', h('div', {},
    item('一键导出评审结果', '全部评完后一个文件出齐：实时评分（含所在分组与组内、总排名）+ 评分明细与意见 + 说明；未评完会被拒绝。',
      (b) => finalExport(b), pill('实时口径', 'ok')),
    item('实时评分（过程稿）', '不等专家评完即可导出，缺的格写「未评」；末张「说明」标注未评完与仅供参考。',
      (b) => dl('/api/export/live-scores', { batch_id: batchId }, b), pill('可提前导', 'blue')),
    item('项目 × 专家总分表', '一行一评审对象，一列一位专家的整体总分。',
      (b) => snapshotExport('/api/export/score-matrix', { batch_id: batchId, snapshot_id: state.snapshot_id },
        state.snapshot_id ? '按所选汇总快照出表。' : '未选快照：按当前有效提交出表。', b)),
    item('排名表与等级划定', '按快照总分排序划定等级，须选快照。',
      (b) => {
        if (!state.snapshot_id) { toastErr('排名表与等级划定必须选择汇总快照'); return; }
        snapshotExport('/api/export/ranking', { batch_id: batchId, snapshot_id: state.snapshot_id },
          '按所选汇总快照出表。', b);
      }, pill('需选快照', 'blue')),
    item('评分明细与意见', '总分 + 总体意见 + 按分数判定的档位。',
      (btn) => snapshotExport('/api/export/detail',
        { batch_id: batchId, snapshot_id: state.snapshot_id, expert_id: state.expert_id },
        state.snapshot_id ? '按所选汇总快照的范围出表。' : '未选快照：按全部评审对象的当前提交出表。', btn)))));

  /* ---- 过程类 ---- */
  wrap.append(card('过程与进度', h('div', {},
    item('评审对象清单', '汇总表字段出表，非评审材料。',
      (b) => dl('/api/export/projects', { batch_id: batchId }, b)),
    item('评审进度与催办名单', '各专家任务量与待评清单。',
      (b) => dl('/api/export/progress', { batch_id: batchId }, b)))));

  /* ---- 审计与材料 ---- */
  wrap.append(card('留痕与材料', h('div', {},
    item('操作日志', '按当前届次导出。',
      (b) => dl('/api/export/audit', { batch_id: batchId }, b)),
    item('评审材料打包（zip）', '按本届次冻结的材料要求打包每项评审对象的当前版文件（成果奖是主材料 + 附件两份，通用类型按配置可能是三类或更多）。',
      (b) => dl('/api/export/material-pack', { batch_id: batchId, current: state.current_only ? '1' : '0' }, b), packSwitch))));

  wrap.append(templateCard);

  function item(name, desc, onClick, extra) {
    /* 状态一律交给 dl()（含"导出期间再点一次要给提示"），这里只负责把被点的按钮交下去 */
    const button = regExport(h('button', { class: 'btn sm primary' }, '导出'));
    button.onclick = () => onClick(button);
    return h('div', { class: 'row between export-item', style: { padding: '12px 0', borderBottom: '1px solid var(--line)' } },
      h('div', { style: { flex: '1', minWidth: '260px' } }, h('b', {}, name), h('div', { class: 'sub', style: { marginTop: '3px', lineHeight: '1.7' } }, desc)),
      h('div', { class: 'row' }, extra || null, button));
  }

  async function dl(path, query, button) {
    if (exporting) { toast('上一个导出还在进行，请稍候', 'warn'); return; }
    if (button) regExport(button);            // 直接写在卡片里的按钮也进同一套状态管理
    exporting = true; paintExportButtons(button || null);
    toast('已开始下载');
    try { await api.download(path, query); }
    catch (e) { toastErr(e.message || '导出失败'); }
    finally { exporting = false; paintExportButtons(null); }
  }
  return wrap;
}

const fmtShort = s => (s ? String(s).slice(5, 16) : '—');
