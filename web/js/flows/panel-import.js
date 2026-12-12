/**
 * 「建组 → 固定评委 → 派发」表导入向导。
 * 从 panel.js 拆出：它是一次性的三步导入流程，与分组页的列表/详情/调剂逻辑没有交集，
 * panel.js 只保留入口按钮与 after（刷新）回调。
 */
import { api } from '../api.js';
import { h, clear, put, stat, table, tag, pill, note, modal, confirmBox, toastOk, toastErr } from '../ui.js';

export function openPanelImport(ctx, batchId, after) {
  const fileIn = h('input', { type: 'file', accept: '.xlsx,.xls' });
  const out = h('div', { class: 'mt4' });
  const err = h('div', { class: 'err-text' });
  const stepTip = h('span', { class: 'sub' }, '第 1 步：选择工作簿 → 解析预览');
  const parseBtn = h('button', { class: 'btn', disabled: true }, '① 解析预览');
  const commitBtn = h('button', { class: 'btn primary', disabled: true }, '② 正式导入');
  /* 表里若有"已下发任务的评审对象要换组"，必须先由管理员明确同意收回，②才允许点。
     与材料导入的同名覆盖确认一个路子：代价写在眼前，勾选了才执行。 */
  const recallBox = h('div', { class: 'mt4' });
  let recallCb = null;
  let plan = null;

  function fd() {
    const f = fileIn.files && fileIn.files[0];
    const form = new FormData();
    form.append('file', f);
    form.append('batch_id', batchId);
    if (recallCb && recallCb.checked) form.append('allow_recall_unscored', 'true');
    return form;
  }
  function syncBtns() {
    parseBtn.disabled = !(fileIn.files && fileIn.files.length);
    const need = !!(plan && plan.summary && plan.summary.recall_required);
    commitBtn.disabled = !(plan && plan.summary && plan.summary.blocked === false) || (need && !(recallCb && recallCb.checked));
  }
  fileIn.onchange = () => { plan = null; clear(out); clear(recallBox); recallCb = null; syncBtns(); stepTip.textContent = fileIn.files.length ? '已选择文件，点①解析预览' : '第 1 步：选择工作簿 → 解析预览'; };

  function renderPlan(d) {
    const s = d.summary || {};
    clear(out);
    clear(recallBox);
    recallCb = null;
    out.append(h('div', { class: 'grid c4' },
      stat('评审组', `${s.groups_total}${s.groups_new ? `（新建 ${s.groups_new}）` : ''}`),
      stat('归组评审对象', s.projects_to_group, s.projects_moved ? `含调剂 ${s.projects_moved}` : '全部新归组'),
      stat('评委人次', s.panel_members),
      stat('应派任务', s.tasks_expected, s.avoidance_skips ? `回避跳过 ${s.avoidance_skips}` : '无回避冲突')));
    out.append(table({
      compact: true,
      columns: [
        { title: '评审组', render: g => h('div', {}, h('b', {}, g.name), g.is_new ? tag('新建', 'blue') : tag('沿用', 'grey')) },
        { title: '评审对象', mono: true, align: 'right', render: g => `${g.projects.length} / 限 ${g.min_projects}~${g.max_projects}` },
        { title: '评委', mono: true, align: 'right', render: g => `${g.experts.length} 人` },
        { title: '应派', mono: true, align: 'right', render: g => g.tasks_expected },
        { title: '评委名单', render: g => g.experts.map(x => x.name).join('、') || '—' },
        { title: '调剂', render: g => {
          if (!g.moved.length) return '—';
          const n = g.projects.reduce((a, x) => a + (x.tasks_unscored || 0), 0);
          return h('div', { class: 'row' }, pill(`跨组调剂 ${g.moved.length} 项`, 'warn'), n ? pill(`需收回 ${n} 条待评任务`, 'danger') : null);
        } },
      ],
      rows: d.groups || [], empty: '没有可导入的组',
    }));
    if ((d.issues || []).length) {
      out.append(note(h('div', {}, h('b', {}, `${d.issues.length} 处需修正`),
        table({ compact: true, columns: [{ title: 'sheet', width: '96px', render: x => x.sheet },
          { title: '行', width: '56px', mono: true, render: x => x.no }, { title: '列', width: '120px', render: x => x.field },
          { title: '原因', render: x => x.reason }], rows: d.issues })), 'danger'));
    }
    if ((d.warnings || []).length) out.append(note(h('ul', {}, ...d.warnings.map(w => h('li', {}, w))), 'warn'));
    if ((d.avoidance || []).length) {
      out.append(note(h('div', {}, h('b', {}, `回避预演：${d.avoidance.length} 对评委×评审对象将被跳过`),
        h('ul', {}, ...d.avoidance.slice(0, 10).map(a => h('li', {}, `${a.group} · 序号 ${a.project_seq} ${String(a.project).slice(0, 18)}… ← ${a.expert}（${a.reasons}）`)))), 'warn'));
    }
    /* 收回确认：单独放在②按钮上方，勾不上就不让导入 */
    if (s.recall_required) {
      recallCb = h('input', { type: 'checkbox', onchange: () => syncBtns() });
      recallBox.append(note(h('div', {},
        h('label', { class: 'check' }, recallCb,
          h('b', {}, `同意收回 ${s.tasks_recall} 条尚未提交评分的任务`),
          h('span', { class: 'sub' }, `（涉及 ${s.projects_recall} 项评审对象）`)),
        h('div', { class: 'sub', style: { marginTop: '6px' } },
          '收回的任务转历史留痕、不删除，专家端立即看不到该评审对象；到新组后需按该组名单重新派发。已有评委提交评分的评审对象不会出现在本次调剂里（预览会被判为需修正的问题）。')),
        'warn'));
      stepTip.textContent = '预览需确认收回未评分任务后才可导入';
    }
    syncBtns();
  }

  parseBtn.onclick = async () => {
    parseBtn.disabled = true; err.textContent = ''; clear(out).append(h('div', { class: 'skel' }));
    try {
      const d = await api.form('/api/groups/import-panel/preview', fd());
      plan = d; renderPlan(d);
      stepTip.textContent = d.summary.blocked ? '预览存在错误，修正后再导入' : '预览通过，可点②正式导入';
    } catch (e) { plan = null; err.textContent = e.message || '解析失败'; clear(out); toastErr(e.message || '解析失败'); }
    finally { syncBtns(); }
  };

  commitBtn.onclick = async () => {
    const s = plan.summary;
    if (!await confirmBox({ title: '正式导入分组配置', okText: `导入 ${s.groups_total} 个组`, danger: true,
      message: `将建组/改组 ${s.groups_total} 个（新建 ${s.groups_new}）、归组 ${s.projects_to_group} 项（含跨组调剂 ${s.projects_moved}）、设置评委 ${s.panel_members} 人次，并按「组内评审对象 × 固定评委」自动派发 ${s.tasks_expected} 条任务。`,
      detail: `换组涉及的未评分任务会被收回（${s.tasks_recall || 0} 条，转历史留痕）；名单外专家已提交评分的任务收回后按「不计入」处理，分数在实时评分表与明细里留痕可查；已有评委交分的评审对象不允许换组（预览会判为需修正）；命中回避的评审对象跳过并留痕。` })) return;
    commitBtn.disabled = true; err.textContent = '';
    clear(out).append(h('div', { class: 'skel' }));
    try {
      const r = await api.form('/api/groups/import-panel/commit', fd());
      const st = r.stats || {};
      /* 用 put() 而不是 .append(...)：这里有一块"只在真的收回了已交分任务时才加"的提示，
         交给原生 append 会把 null 印成文字（本轮点击验证时就在结果页看到了 "null"）。 */
      put(clear(out),
        h('div', { class: 'grid c4' },
          stat('导入成功组', `${st.groups_ok}/${st.groups_total}`, st.groups_failed ? `失败 ${st.groups_failed}` : '全部成功', st.groups_failed ? 'warn' : 'ok'),
          stat('新建组', st.groups_created),
          stat('新派任务', st.tasks_assigned, st.tasks_skipped ? `跳过 ${st.tasks_skipped}` : '', st.tasks_skipped ? 'warn' : 'ok'),
          stat('收回任务', (st.tasks_recalled || 0) + (st.tasks_recalled_by_move || 0),
            `调剂收回 ${st.tasks_recalled_by_move || 0} · 名单外 ${st.tasks_recalled || 0}${st.tasks_recalled_scored ? `；其中 ${st.tasks_recalled_scored} 条已交分（转不计入）` : ''}`,
            st.tasks_recalled_scored ? 'danger' : '')),
        st.tasks_recalled_scored ? note(`有 ${st.tasks_recalled_scored} 条被收回的任务已提交评分：分数不删除，但按「不计入」处理，可在「评分汇总 · 实时评分表」与评分明细里查留痕。`, 'warn') : null,
        table({ compact: true, columns: [
          { title: '评审组', render: x => x.name },
          { title: '结果', render: x => x.errors.length ? pill('失败', 'danger') : pill('完成', 'ok') },
          { title: '归组', mono: true, align: 'right', render: x => `新增 ${x.projects_added} · 调剂 ${x.projects_moved}${x.tasks_recalled_by_move ? `（收回 ${x.tasks_recalled_by_move} 条待评任务）` : ''} · 原属 ${x.projects_kept}` },
          { title: '评委', mono: true, align: 'right', render: x => `+${x.panel_added} / -${x.panel_removed}` },
          { title: '派发', mono: true, align: 'right', render: x => x.dispatch ? `派 ${x.dispatch.assigned} · 收 ${x.dispatch.recalled}${x.dispatch.recalled_scored ? `（已交分 ${x.dispatch.recalled_scored}）` : ''} · 跳 ${x.dispatch.skipped}` : '—' },
          { title: '说明', render: x => x.errors.join('；') || '—' },
        ], rows: r.results || [] }));
      stepTip.textContent = '导入完成';
      toastOk(`批量导入完成：${st.groups_ok}/${st.groups_total} 个组，新派 ${st.tasks_assigned} 条任务`);
      plan = null; syncBtns();
      after && await after();
    } catch (e) {
      err.textContent = e.message || '导入失败'; clear(out);
      const list = (e.extra && e.extra.issues) || [];
      if (list.length) renderPlan({ summary: plan.summary, issues: list, warnings: [], avoidance: [], groups: plan.groups });
      toastErr(e.message || '导入失败');
      syncBtns();
    }
  };

  const m = modal({
    title: '批量导入建组配置（建组·评委·派发）', size: 'xwide',
    body: h('div', {},
      note(h('div', {}, h('b', {}, '模板：'), '三个 sheet —— 评审组 / 组内评审对象（按推荐序号）/ 组评委（按登录账号）')),
      h('div', { class: 'row' }, h('label', {}, '工作簿（.xlsx）'), fileIn),
      h('div', { class: 'mt4' }, out, recallBox)),
    footer: h('div', { class: 'row between' }, err, h('div', { class: 'row' },
      stepTip, h('button', { class: 'btn', onclick: () => m.close() }, '关闭'), parseBtn, commitBtn)),
  });
  syncBtns();
  return m;
}
