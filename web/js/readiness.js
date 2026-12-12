/**
 * 派发前完整性校验的共用视图（评审对象页 / 分组与评委页都用它）。
 * 只负责展示接口 /api/projects/readiness 的结论：阻断项必须补齐才允许把评审对象发送给专家，
 * 提示项（回避冲突、完成人名单缺失）不拦派发，只说明后果。
 */
import { api } from './api.js';
import { h, clear, table, tag, pill, note, stat, modal, toastOk, toastErr } from './ui.js';

const LEVEL = { block: ['阻断', 'danger'], warn: ['提示', 'warn'] };
const MAX_PROBLEM_ROWS = 20;

const PROB_COLS = {
  batch_config: [{ title: '问题', render: x => x.what || '—' }],
  template: [{ title: '问题', render: x => x.what || '—' }],
  projects: [{ title: '问题', render: x => x.what || '—' }],
  grouped: [
    { title: '原始序号', width: '90px', mono: true, render: x => x.recommend_seq ?? '—' },
    { title: '评审对象名称', render: x => x.title || '—' },
  ],
  materials: [
    { title: '原始序号', width: '90px', mono: true, render: x => x.recommend_seq ?? '—' },
    { title: '评审对象名称', render: x => x.title || '—' },
    { title: '所在评审组', width: '160px', render: x => x.group_name || '未分组' },
    { title: '缺少材料', width: '260px', render: x => (x.missing || '—') },
  ],
  group_panel: [
    { title: '评审组', width: '200px', render: x => x.group || '—' },
    { title: '组内评审对象', width: '100px', align: 'right', mono: true, render: x => `${x.project_count ?? 0} 项` },
    { title: '说明', render: () => '尚未设定固定评委名单，派发时无评委可承接' },
  ],
  group_limits: [
    { title: '评审组', width: '200px', render: x => x.group || '—' },
    { title: '组内评审对象', width: '100px', align: 'right', mono: true, render: x => `${x.project_count ?? 0} 项` },
    { title: '问题', render: x => x.why || '—' },
  ],
  panel_accounts: [
    { title: '评审组', width: '200px', render: x => x.group || '—' },
    { title: '专家', width: '140px', render: x => x.expert || '—' },
    { title: '问题', render: x => x.why || '—' },
  ],
  /* 与其它 11 个校验项同一套中文明细表：缺这一项时明细区只能把后端对象 JSON.stringify 出来 */
  expert_shortage: [
    { title: '原始序号', width: '90px', mono: true, render: x => x.recommend_seq ?? '—' },
    { title: '评审对象名称', render: x => x.title || '—' },
    { title: '所在评审组', width: '160px', render: x => x.group || '—' },
    { title: '问题说明', render: x => x.why || '—' },
  ],
  avoidance: [
    { title: '评审组', width: '150px', render: x => x.group || '—' },
    { title: '原始序号', width: '90px', mono: true, render: x => x.recommend_seq ?? '—' },
    { title: '评审对象名称', render: x => x.title || '—' },
    { title: '专家', width: '110px', render: x => x.expert || '—' },
    { title: '回避原因', width: '300px', render: x => h('span', { class: 'err-text' }, x.reason || '—') },
  ],
  members: [
    { title: '原始序号', width: '90px', mono: true, render: x => x.recommend_seq ?? '—' },
    { title: '评审对象名称', render: x => x.title || '—' },
    { title: '说明', width: '320px', render: () => '「完成人名单」为空，回避判定会漏拦完成人本人' },
  ],
  match_keys: [
    { title: '原始序号', width: '90px', mono: true, render: x => x.recommend_seq ?? '—' },
    { title: '评审对象名称', render: x => x.title || '—' },
    { title: '现状', width: '300px', render: x => x.why || '—' },
  ],
};

/**
 * 准备度步骤条：把 12 个校验项归成管理员心里的 5 件事，按顺序摆出来。
 * 只看结论不看图是看不懂"还差什么"的，所以每一步都直接写"下一步点哪里"，
 * 并且每一步都只读服务端那份 readiness，界面不另算一套（两处各算迟早分叉）。
 */
const STEPS = [
  { key: 'setup', name: '定好届次与评分表', checks: ['batch_config', 'template'], go: 'batches', act: '去届次与评分表' },
  { key: 'data', name: '评审对象与材料进库', checks: ['projects', 'materials', 'members', 'match_keys'], go: 'projects', act: '去导入评审对象与材料' },
  { key: 'group', name: '评审对象归组', checks: ['grouped', 'group_limits'], go: 'projects', act: '去分组' },
  { key: 'panel', name: '每组配好评委', checks: ['group_panel', 'panel_accounts', 'expert_shortage'], go: 'panel', act: '去配评委名单' },
  { key: 'dispatch', name: '回避与派发', checks: ['avoidance'], go: 'panel', act: '去派发任务' },
];

export function readinessStepper(r, ctx) {
  if (!r || !Array.isArray(r.checks)) return h('div', { class: 'sub' }, '准备度校验暂不可用');
  const byKey = new Map(r.checks.map(c => [c.key, c]));
  const s = r.stats || {};
  const host = h('div', { class: 'steps' });
  let firstStuck = null;
  STEPS.forEach((st, i) => {
    const list = st.checks.map(k => byKey.get(k)).filter(Boolean);
    if (!list.length) return;
    const bad = list.filter(c => !c.ok && c.level === 'block');
    const warn = list.filter(c => !c.ok && c.level === 'warn');
    const state = bad.length ? 'todo' : warn.length ? 'warn' : 'done';
    if (state === 'todo' && !firstStuck) firstStuck = st;
    /* 最后一步额外看派发做没做：全部校验通过但一条都没派，一样不算"完成" */
    const notDispatched = st.key === 'dispatch' && Number(s.tasks_expected) > 0 && Number(s.tasks_dispatched) === 0;
    const shown = notDispatched && state === 'done' ? 'warn' : state;
    const detail = (bad.length ? bad : warn).map(c => `${c.label}${c.count ? `（${c.count}）` : ''}`).join('、')
      || (notDispatched ? `应派 ${s.tasks_expected} 条，尚未派发` : list.map(c => c.label).join('、'));
    host.append(h('div', { class: `step step--${shown}` },
      h('div', { class: 'step-no' }, String(i + 1)),
      h('div', { class: 'step-main' },
        h('div', { class: 'step-name' }, st.name,
          shown === 'done' ? pill('已就绪', 'ok') : shown === 'warn' ? pill('有提示', 'warn') : pill('未补齐', 'danger')),
        h('div', { class: 'sub', title: detail }, detail),
        shown === 'todo' ? h('div', { class: 'sub' }, (bad[0]?.hint || bad.map(c => c.hint).filter(Boolean).join('；') || '按左侧明细补齐')) : null),
      h('button', { class: 'btn sm' + (shown === 'todo' ? ' primary' : ''), onclick: () => ctx.go(st.go) }, st.act)));
  });
  return h('div', {}, host,
    r.ok && !firstStuck && Number(s.tasks_dispatched) >= Number(s.tasks_expected) && Number(s.tasks_expected) > 0
      ? note(h('div', {}, h('b', {}, `本届次已具备评审条件：评审对象 ${s.projects_total} 项，任务 ${s.tasks_dispatched} / ${s.tasks_expected} 条已派发。`),
        '专家登录后即可开始打分；材料后续更新会自动转为"需重评"。'), 'ok')
      : null);
}

/** 工具条上的一行结论：管理员不用点开详情也能知道下一步该做什么 */
export function readinessLine(r) {
  if (!r) return h('span', { class: 'sub' }, '校验状态加载中…');
  const s = r.stats || {};
  if (r.ok) return h('span', { class: 'row' }, pill('校验通过 · 可发送给专家', 'ok'),
    h('span', { class: 'sub' }, `评审对象 ${s.projects_total} 项 · 应派任务 ${s.tasks_expected} 条 · 已派 ${s.tasks_dispatched} 条`));
  const bits = [];
  if (s.ungrouped) bits.push(`未分组 ${s.ungrouped} 项`);
  if (s.materials_missing) bits.push(`缺材料 ${s.materials_missing} 项`);
  if (s.groups_without_panel) bits.push(`无名单 ${s.groups_without_panel} 组`);
  /* 摘要条只点名 1~3 个最常见的缺口，其余用「等 N 项」收尾。
     + 的优先级高于 ||，后缀必须加在整条表达式外面；bits 为空时全部列完，不该再补"等 N 项"。
     计数扣掉 bits 已覆盖的项数，避免把已点名的那几条又算进"其余"。 */
  const rest = Math.max(0, (r.blocking || []).length - bits.length);
  return h('span', { class: 'row' }, pill('校验未通过 · 暂不能派发', 'danger'),
    h('span', { class: 'sub' }, (bits.join(' · ') || (r.blocking || []).join(' · '))
      + (bits.length && rest > 0 ? ` 等 ${rest} 项` : '')));
}

/** 详情主体：结论 → 数字 → 校验项表 → 每个未通过项的明细 */
export function readinessView(r) {
  const host = h('div');
  const s = r.stats || {};
  host.append(r.ok
    ? note(h('div', {}, h('b', {}, '完整性校验全部通过。'), '现在可以把本组/本届次评审对象发送给专家；派发时命中回避的「专家 × 评审对象」仍会自动跳过。'), 'ok')
    : note(h('div', {}, h('b', {}, '完整性校验未通过，派发已被拦下。'),
      h('div', {}, `需先补齐：${(r.checks || []).filter(c => c.level === 'block' && !c.ok).map(c => c.label).join('、') || '评审对象'}`),
      (r.checks || []).some(c => c.level === 'warn' && !c.ok)
        ? h('div', { class: 'sub' }, `另有提示项：${(r.checks || []).filter(c => c.level === 'warn' && !c.ok).map(c => `${c.label}（${c.note || c.count}）`).join('、')}——这些不拦派发`)
        : null), 'danger'));

  host.append(h('div', { class: 'grid c6' },
    stat('评审对象', s.projects_total ?? 0, `未分组 ${s.ungrouped ?? 0} 项`, s.ungrouped ? 'warn' : ''),
    stat('材料齐备', `${s.materials_ready ?? 0}/${s.projects_total ?? 0}`, '主材料 + 附件都要有当前版', s.materials_missing ? 'danger' : 'ok'),
    stat('评审组', s.groups_total ?? 0, `已配名单 ${Math.max(0, (s.groups_total ?? 0) - (s.groups_without_panel ?? 0))} 组`, s.groups_without_panel ? 'warn' : ''),
    stat('名单人次', s.panel_total ?? 0, '组内评委 × 组', ''),
    stat('应派任务', s.tasks_expected ?? 0, '评审对象数 × 本组评委数', ''),
    stat('已派任务', s.tasks_dispatched ?? 0, '当前生效任务', s.tasks_expected && !s.tasks_dispatched ? 'warn' : '')));

  host.append(h('div', { class: 'mt4' }, table({
    className: 'compact',
    columns: [
      { title: '校验项', width: '230px', render: c => c.label },
      { title: '级别', width: '76px', render: c => tag(...(LEVEL[c.level] || [c.level, 'grey'])) },
      { title: '结论', width: '86px', render: c => (c.ok ? pill('通过', 'ok') : pill(c.level === 'warn' ? '有提示' : '未通过', c.level === 'warn' ? 'warn' : 'danger')) },
      { title: '数量', width: '70px', align: 'right', mono: true, render: c => (c.count ?? 0) },
      { title: '当前情况', width: '240px', render: c => h('span', { class: 'sub' }, c.note || '—') },
      { title: '怎么补', render: c => (c.ok ? h('span', { class: 'sub' }, '—') : h('span', {}, c.hint || '—')) },
    ],
    rows: r.checks || [], empty: '没有校验项',
  })));

  for (const c of (r.checks || []).filter(x => !x.ok && (x.problems || []).length)) {
    const cols = PROB_COLS[c.key] || [{ title: '问题', render: x => JSON.stringify(x) }];
    const list = (c.problems || []).slice(0, MAX_PROBLEM_ROWS);
    host.append(h('h4', { style: { margin: '16px 0 6px' } },
      `${c.label}明细（${c.count} 条${c.count > MAX_PROBLEM_ROWS ? `，仅列前 ${MAX_PROBLEM_ROWS} 条` : ''}）`),
      table({ compact: true, columns: cols, rows: list }));
  }
  host.append(h('div', { class: 'sub mt4' }, `校验时间 ${r.checked_at || '—'}${r.scoped ? ' · 范围：单个评审组' : ' · 范围：整个届次'}`));
  return host;
}

/**
 * 打开校验详情弹层。接口失败或 409 带回的报告都能直接渲染，
 * 因此派发被拦时也能原地查看"到底缺什么"。
 */
export function openReadinessModal(ctx, { groupId = null, report = null, title = '派发前完整性校验' } = {}) {
  const body = h('div');
  const m = modal({ title, size: 'xwide', body,
    footer: h('div', { class: 'row between' },
      h('span', { class: 'sub' }, '阻断项补齐后即可派发；材料可分批多次导入'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => load(true) }, '重新校验'),
        h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭'))) });

  async function load(showToast) {
    clear(body).append(h('div', { class: 'sub' }, '正在校验…'));
    let r = report;
    try {
      r = await api.get('/api/projects/readiness', { batch_id: ctx.store.batchId, group_id: groupId || undefined });
      report = null;
    } catch (e) {
      clear(body).append(note(`校验失败：${e.message}`, 'danger'));
      toastErr(e.message);
      return;
    }
    clear(body).append(readinessView(r));
    if (showToast) {
      if (r.ok) toastOk('完整性校验通过');
      else toastErr(`校验未通过：${(r.blocking || []).join('、') || '存在阻断项'}`);
    }
  }
  if (report) clear(body).append(readinessView(report));
  else load(false);
  return m;
}
