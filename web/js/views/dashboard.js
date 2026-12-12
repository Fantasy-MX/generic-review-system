import { api } from '../api.js';
import { h, card, stat, table, pill, tag, note, bar, fmtDT, toast, toastOk, toastErr, confirmBox, empty, modal, formModal, clear } from '../ui.js';
import { PROJ_LABEL, BATCH_LABEL, auditActionLabel, strategyLabel } from '../domain.js';
import { readinessStepper, readinessLine, openReadinessModal } from '../readiness.js';

export const title = '进度看板';

export async function render(ctx) {
  const wrap = h('div');
  if (!ctx.store.batchId) { wrap.append(note('尚无届次', 'warn')); return wrap; }

  const ov = { groups: [] };
  /* 准备度校验与看板同批取：步骤条要在第一眼就看到，不该让管理员再点一次 */
  const [d, ovErr, ready, gapRes] = await Promise.all([
    api.get('/api/dashboard', { batch_id: ctx.store.batchId }),
    api.get('/api/assign/groups-overview', { batch_id: ctx.store.batchId }).then(x => { ov.groups = x.groups || []; return null; }).catch(e => e),
    api.get('/api/projects/readiness', { batch_id: ctx.store.batchId }).catch(e => ({ error: e.message })),
    api.get('/api/assign/gaps', { batch_id: ctx.store.batchId, status: 'pending' }).catch(() => ({ gaps: [], counts: {} })),
  ]);
  if (d.auto_advanced?.length) toast(`系统已自动推进 ${d.auto_advanced.length} 个届次阶段`, 'ok', 4200);
  const gaps = gapRes.gaps || [];
  const { batch, projects, tasks, groups, experts, snapshots, material_pending: matPend, late, recent_audit: recent } = d;
  const ovMap = {};
  ov.groups.forEach(g => { ovMap[g.id] = g; });
  const gapTotal = ov.groups.reduce((a, g) => a + (Number(g.gap) || 0), 0);
  const expTotal = ov.groups.reduce((a, g) => a + (Number(g.tasks_expected) || 0), 0);
  const gotTotal = ov.groups.reduce((a, g) => a + (Number(g.panel_task_count) || 0), 0);
  const panelBad = ov.groups.filter(g => !g.ready);

  /* 顶部：届次与时间节点 */
  wrap.append(card(null, h('div', { class: 'row between' },
    h('div', {},
      h('h2', {}, batch.name),
      h('div', { class: 'sub' }, `编号 ${batch.code} · ${batch.level} · 状态 ${statusLabel(batch.status)}`),
      h('div', { class: 'row', style: { marginTop: '8px' } },
        h('span', { class: 'tag plain' }, `评审开始 ${fmtDT(batch.review_start)}`),
        h('span', { class: 'tag plain' }, `评审截止 ${fmtDT(batch.review_end)}`),
        late.expired ? pill('已过截止时间', 'danger') : pill('评审进行中', 'ok'))),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => ctx.go('summary') }, '前往评分汇总'),
      h('button', { class: 'btn primary', onclick: () => remindAll() }, '一键催办未提交专家')))));

  /* 组级截止与届次截止不是一个数：专家端按"本组与届次取较早"，而看板/催办按届次算。
     不改提醒与催办口径，只把差异摆出来，避免管理员拿一个届次数字理解所有人。 */
  const earlyGroups = (d.groups || []).filter(g => g.review_end && String(g.review_end) !== String(batch.review_end));
  if (earlyGroups.length) {
    wrap.append(note(h('div', {},
      h('b', {}, '组级截止与届次不同：'),
      h('div', { class: 'sub' }, `下方逾期与催办按届次截止 ${fmtDT(batch.review_end)} 计算；专家端按"本组截止与届次取较早"，以下组会先到期：`),
      h('ul', {}, ...earlyGroups.map(g => h('li', {}, `${g.name}：${fmtDT(g.review_end)}${String(g.review_end) < String(batch.review_end) ? '（早于届次）' : '（晚于届次，实际仍按届次截止）'}`))))));
  }

  /* 准备度步骤条：派发前的五件事按顺序摆在这里，卡住的这一步直接给出入口 */
  wrap.append(card('评审准备度', ready.error
    ? h('div', { class: 'row' }, h('span', { class: 'sub' }, `准备度校验读取失败：${ready.error}`),
      h('button', { class: 'btn sm ghost', onclick: () => ctx.reload() }, '重试'))
    : h('div', {},
      h('div', { class: 'row', style: { marginBottom: '10px' } }, readinessLine(ready),
        h('button', { class: 'btn sm ghost', onclick: () => openReadinessModal(ctx, { report: ready }) }, '查看 12 项明细')),
      readinessStepper(ready, ctx))));

  /* 统计块 */
  wrap.append(h('div', { class: 'grid c4' },
    stat('评审对象', projects.total, Object.entries(projects.by_status).map(([k, v]) => `${statusLabel(k)} ${v}`).join(' · ')),
    stat('提交进度', `${tasks.rate}%`, `${tasks.submitted} / ${tasks.total} 项任务已提交总分`, tasks.rate >= 90 ? 'ok' : tasks.rate < 50 ? 'danger' : 'warn'),
    stat('按组派发完整度', expTotal ? `${Math.round(gotTotal / expTotal * 100)}%` : '—',
      `应派 ${expTotal} 条（评审对象 × 固定评委）／已派 ${gotTotal} 条，差额 ${gapTotal}`, gapTotal ? 'warn' : ov.groups.length ? 'ok' : ''),
    /* 截止前只说"未提交"，逾期字样留给真的过了截止时间之后，避免措辞与事实不符 */
    stat('参评专家', experts.length,
      `${late.expired ? '逾期未提交' : '尚未提交'} ${late.rows.filter(x => x.c > 0).length} 人`)));

  if (ovErr) wrap.append(note(`按组派发概览读取失败：${ovErr.message}`, 'warn'));

  /* ---- 回避缺口：派发时被回避规则自动跳过的那些「专家 × 评审对象」，必须有人签收 ---- */
  /* 不闭这个环，"跳过了"就等于"少一个人评"，而专家与管理员都不知道自己少评了一项 */
  if (gaps.length) {
    wrap.append(card(`回避缺口待处理（${gaps.length} 条）`, h('div', {},
      h('div', { class: 'row between' },
        h('div', { class: 'sub' }, '派发时因回避规则被跳过的「专家 × 评审对象」。每条要么补派别的评委，要么由你签收"就不补派"并写明原因。'),
        h('button', { class: 'btn sm primary', onclick: () => openGaps() }, `逐条处理（${gaps.length}）`)),
      table({
        compact: true,
        columns: [
          { title: '原始序号', width: '84px', mono: true, render: g => g.recommend_seq ?? '—' },
          { title: '评审对象名称', render: g => g.project_title },
          { title: '评审组', width: '140px', render: g => g.group_name },
          { title: '被回避的评委', width: '120px', render: g => g.expert_name },
          { title: '为什么跳过', render: g => h('span', { class: 'sub' }, g.reason || '—') },
          { title: '登记时间', width: '140px', render: g => fmtDT(g.created_at) },
        ], rows: gaps.slice(0, 6), empty: '暂无',
      }),
      gaps.length > 6 ? h('div', { class: 'sub mt4' }, `另有 ${gaps.length - 6} 条，点「逐条处理」看全表`) : null)));
  }
  if (byStatus(tasks.by_status, 'needs_recheck')) {
    wrap.append(note(h('div', {},
      h('b', {}, `${byStatus(tasks.by_status, 'needs_recheck')} 条任务需重评`)), 'danger'));
  }

  /* 分组健康度与派发情况 */
  const groupTable = table({
    compact: true,
    columns: [
      { title: '评审组', key: 'name' },
      { title: '方向', render: g => g.discipline || (ovMap[g.id] && ovMap[g.id].discipline) || '—' },
      { title: '评审对象数', mono: true, align: 'right', render: g => `${g.project_count} / 限 ${g.min_projects}~${g.max_projects}` },
      { title: '固定评委', mono: true, align: 'right', render: g => {
        const o = ovMap[g.id];
        return o ? h('div', {}, h('b', { class: 'mono' }, `${o.panel_count} 人`),
          h('div', { class: 'sub' }, o.panel_names || '尚未设定名单')) : `${g.expert_count} 人`;
      } },
      { title: '应派 / 已派', align: 'right', render: g => {
        const o = ovMap[g.id];
        if (!o) return '—';
        return h('div', {}, h('span', { class: 'mono' }, `${o.panel_task_count} / ${o.tasks_expected}`),
          bar(o.tasks_expected ? Math.round(Number(o.panel_task_count) / Number(o.tasks_expected) * 100) : 0, o.gap ? 'warn' : 'ok'));
      } },
      { title: '差额', mono: true, align: 'right', render: g => {
        const o = ovMap[g.id];
        if (!o) return '—';
        return o.gap ? pill(String(o.gap), 'warn') : pill('0', 'ok');
      } },
      { title: '校验', render: g => {
        const o = ovMap[g.id];
        if (o && !o.ready) return pill('尚未配评委', 'danger');
        return g.ok ? pill('符合上下限', 'ok') : pill('需调整', 'warn');
      } },
      { title: '', render: g => h('div', { class: 'ops' },
        h('button', { class: 'btn sm', onclick: () => ctx.go('panel', { group_id: g.id }) }, '分组与评委')) },
    ], rows: groups, empty: '尚未建立评审组',
  });
  wrap.append(card('评审组与派发进度', groups.length ? groupTable : empty('尚未建立评审组'),
    h('div', { class: 'sub' },
      panelBad.length ? h('b', {}, `${panelBad.length} 个组尚未指定固定评委。`) : null,
      gapTotal ? h('div', {}, `尚有 ${gapTotal} 条任务待派发`) : null)));

  /* 材料齐备（两份 PDF：主材料 + 附件材料） */
  if (matPend.length) {
    wrap.append(note(h('div', {},
      h('b', {}, `${matPend.length} 个评审对象的评审材料尚无文件`),
      h('ul', {}, ...matPend.slice(0, 6).map(p => h('li', {}, `${p.recommend_seq ?? '—'} · ${p.title}`)),
        matPend.length > 6 ? h('li', { class: 'sub' }, `…另有 ${matPend.length - 6} 项`) : null),
      h('button', { class: 'btn sm mt4', onclick: () => ctx.go('projects') }, '去上传材料')), 'warn'));
  }

  /* ---- 评审提醒：催办名单要能拿走，定时提醒要能安排 ---- */
  const planBrief = h('span', { class: 'sub plan-brief' }, '正在读取定时提醒…');
  wrap.append(card('评审提醒', h('div', { class: 'col', style: { gap: '10px' } },
    h('div', { class: 'row between' },
      h('div', { class: 'sub' }, '催办名单只列还没评完的人，可复制或下载后逐个联系；定时提醒在截止前自动提醒一次，也可另加自定义时间点。'),
      h('div', { class: 'row' },
        h('button', { class: 'btn sm', onclick: () => openRemindList() }, '催办名单'),
        h('button', { class: 'btn sm', onclick: () => openPlans() }, '定时提醒计划'))),
    h('div', { class: 'row wrap' },
      h('span', { class: 'tag plain' }, `尚未提交 ${late.rows.filter(x => x.c > 0).length} 人`),
      h('span', { class: 'tag plain' }, `评审截止 ${fmtDT(batch.review_end)}`),
      planBrief))));
  loadPlanBrief();

  /* 专家进度 */
  wrap.append(card('专家提交进度', table({
    compact: true,
    columns: [
      { title: '专家', render: e => `${e.name}` },
      { title: '单位', render: e => e.org_name || '—' },
      { title: '学科方向', render: e => e.discipline || '—' },
      { title: '待评', mono: true, align: 'right', render: e => e.open },
      { title: '已提交', mono: true, align: 'right', render: e => e.submitted },
      { title: '需重评', mono: true, align: 'right', render: e => e.recheck ? pill(String(e.recheck), 'danger') : '0' },
      { title: '进度', render: e => bar(e.total ? Math.round((Number(e.submitted) / Number(e.total)) * 100) : 0, e.total && Number(e.submitted) === Number(e.total) ? 'ok' : '') },
      { title: '', render: e => h('div', { class: 'ops' }, h('button', { class: 'btn sm ghost', onclick: () => remindOne(e) }, '催办')) },
    ], rows: experts, empty: '尚未分配评审任务', })));

  /* 快照 + 日志 */
  wrap.append(h('div', { class: 'grid c2' },
    card('汇总快照', table({
      compact: true, className: 'dashboard-snapshots',
      columns: [
        { title: '#', render: s => `第 ${s.seq_no} 次` },
        { title: '策略', render: s => strategyLabel(s.strategy) },
        { title: '范围', render: s => s.group_id ? '单个评审组' : '整届次' },
        { title: '生成时间', render: s => fmtDT(s.calc_at) },
        { title: '状态', render: s => s.locked ? pill('已锁定', 'blue') : pill('可重算', 'grey') },
        { title: '', render: s => h('div', { class: 'ops' }, h('button', { class: 'btn sm ghost', onclick: () => ctx.go('summary', { snapshot: s.id }) }, '查看')) },
      ], rows: snapshots, empty: '尚未生成汇总快照', })),
    card('最近操作', h('div', { class: 'timeline' }, ...(recent.length ? recent.slice(0, 10).map(a =>
      h('div', { class: 'ev' }, h('div', {}, `${a.actor_name || (a.actor_id ? '（账号已删除）' : '系统')} · ${actionLabel(a.action)}`),
        h('div', { class: 't' }, fmtDT(a.created_at)))) : [empty('暂无操作记录')])))));

  /**
   * 回避缺口逐条处理：一条缺口两个出口——去本组补派别的评委，或签收"就不补派"并写明原因。
   * 签收必须有理由（与解锁重算、撤回任务同一口径），理由进留痕，汇总表里该评审对象会标"评委不足"。
   */
  function openGaps() {
    const body = h('div');
    const m = modal({ title: '回避缺口待处理', size: 'xwide', body,
      footer: h('div', { class: 'row between' },
        h('span', { class: 'sub' }, '补派后该条自动转为"已补派"；签收不补派则留下你的理由与操作人'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: () => loadGaps() }, '刷新'),
          h('button', { class: 'btn primary', onclick: () => { m.close(); ctx.reload(); } }, '完成处理'))),
    });
    async function loadGaps() {
      clear(body).append(h('div', { class: 'skel' }));
      let d;
      try { d = await api.get('/api/assign/gaps', { batch_id: ctx.store.batchId, status: 'pending' }); }
      catch (e) { if (body.isConnected) clear(body).append(note(`缺口清单读取失败：${e.message}`, 'danger')); return; }
      /* L-14：弹层可能已被 Esc/遮罩关掉——节点已卸载就不往里写 */
      if (!body.isConnected) return;
      const rows = d.gaps || [];
      const c = d.counts || {};
      clear(body).append(
        h('div', { class: 'grid c3' },
          stat('待处理', c.pending ?? 0, '要么补派，要么签收不补派', c.pending ? 'danger' : 'ok'),
          stat('已接受不补派', c.accepted ?? 0, '该评审对象以少于本组评委数完成评审', ''),
          stat('已补派', c.resolved ?? 0, '换到别的评委后自动销账', '')),
        table({
          compact: true,
          columns: [
            { title: '原始序号', width: '84px', mono: true, render: g => g.recommend_seq ?? '—' },
            { title: '评审对象名称', render: g => g.project_title },
            { title: '评审组', width: '130px', render: g => g.group_name },
            { title: '被回避的评委', width: '116px', render: g => g.expert_name },
            { title: '为什么跳过', render: g => h('span', { class: 'sub' }, g.reason || '—') },
            { title: '', width: '210px', render: g => h('div', { class: 'ops' },
              h('button', { class: 'btn sm', onclick: () => { m.close(); ctx.go('panel', { group_id: g.group_id }); } }, '去补派评委'),
              h('button', { class: 'btn sm ghost', onclick: () => accept(g) }, '接受不补派')) },
          ], rows, empty: '待处理的缺口都清完了——回看板刷新即可看到最新状态',
        }));
    }
    function accept(g) {
      formModal({
        title: `接受不补派：第 ${g.recommend_seq ?? '—'} 项「${String(g.project_title || '').slice(0, 24)}」`,
        intro: h('div', {}, `该评审对象由「${g.group_name}」的评委评分，被回避的评委是 ${g.expert_name}。`,
          h('div', { class: 'sub' }, '签收之后：这条不再提醒补派，该评审对象将以少于本组评委数完成评审，汇总表与导出的"评委数"列会标出「缺 N 位」。理由进操作留痕，事后查得到是谁定的。')),
        fields: [{ name: 'note', label: '为什么不补派', type: 'textarea', required: true, rows: 3, max: 500,
          placeholder: '例如：本组只剩这一位可用评委，该评审对象已由其余 3 位评委评分，均分样本 3 份可接受' }],
        submitText: '确认不补派',
        onSubmit: async v => {
          await api.post(`/api/assign/gaps/${g.id}/accept`, { note: v.note });
          toastOk('已签收该条缺口，理由已留痕');
          loadGaps();
        },
      });
    }
    loadGaps();
  }

  /** 卡片上那一行状态摘要：不进弹层也能看出"下一条什么时候发、发给谁、短信通不通" */
  async function loadPlanBrief() {
    try {
      const d = await api.get('/api/dashboard/plans', { batch_id: ctx.store.batchId });
      const wait = (d.plans || []).filter(p => p.state === 'waiting');
      const ch = d.channel || {};
      planBrief.textContent = wait.length
        ? `下一条定时提醒：${fmtDT(wait[0].at_time)}（还有 ${wait.length} 条待发）`
        : '没有待发的定时提醒（可在「定时提醒计划」里加）';
      if (ch.enabled === false) planBrief.textContent += ' · 短信通道未启用';
      else if (!ch.configured) planBrief.textContent += ` · 短信未配置${ch.reason ? `（${ch.reason}）` : ''}，只发站内`;
    } catch (e) { planBrief.textContent = `定时提醒读取失败：${e.message}`; }
  }

  /** 催办名单：只列还没评完的人，给一段可直接粘进微信/钉钉的文字，另外可下载 csv 自己跟进 */
  async function openRemindList() {
    const body = h('div');
    const m = modal({ title: '催办名单', size: 'wide', body,
      footer: h('div', { class: 'row between' },
        h('span', { class: 'sub' }, '名单按"还有几项没交"排序，先催差得少的更容易收尾'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: () => m.close() }, '关闭'))) });
    clear(body).append(h('div', { class: 'skel' }));
    let d;
    try { d = await api.get('/api/dashboard/remind-list', { batch_id: ctx.store.batchId }); }
    catch (e) { clear(body).append(note(`名单读取失败：${e.message}`, 'danger')); return; }
    const rows = d.rows || [];
    const ta = h('textarea', { rows: Math.min(12, Math.max(3, rows.length)), readonly: true,
      style: { fontFamily: 'var(--mono)', fontSize: 'var(--fs-m)' } });
    ta.value = d.text || '';
    const copy = async () => {
      try { await navigator.clipboard.writeText(ta.value); toastOk('已复制，可直接粘贴发送'); }
      catch { ta.select(); document.execCommand?.('copy'); toast('已选中，按 Ctrl+C 复制', 'warn'); }
    };
    const download = () => {
      const head = ['姓名', '登录账号', '单位', '手机号', '未提交项数', '其中需重评', '合计分配'];
      const lines = [head.join(',')].concat(rows.map(r => [r.name, r.login_name, r.org_name, r.phone, r.pending, r.recheck, r.assigned]
        .map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')));
      const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const a = h('a', { href: URL.createObjectURL(blob), download: `催办名单-${String(d.batch?.name || '本届次').replace(/[\\/:*?"<>|]/g, '_')}.csv` });
      a.click();
      URL.revokeObjectURL(a.href);
      toastOk('已下载催办名单');
    };
    clear(body).append(
      note(h('div', {}, h('b', {}, `${rows.length} 位专家还没评完`),
        h('span', {}, d.batch?.review_end ? `本届次截止 ${fmtDT(d.batch.review_end)}；名单里的"需重评"是材料被实质修改后需要重新确认分数的项。` : '')), 'warn'),
      h('div', { class: 'row mt4' },
        h('button', { class: 'btn sm primary', onclick: copy }, '复制下面这段文字'),
        h('button', { class: 'btn sm', onclick: download }, '下载 csv'),
        h('button', { class: 'btn sm ghost', onclick: () => remindAll() }, '改发站内催办')),
      h('div', { class: 'field mt4' }, h('label', {}, '可直接粘贴的催办文本'), ta),
      table({
        compact: true, rowKey: r => r.expert_id,
        columns: [
          { title: '专家', render: r => r.name },
          { title: '登录账号', mono: true, render: r => r.login_name },
          { title: '单位', render: r => r.org_name || '—' },
          { title: '手机号', mono: true, render: r => r.phone || h('span', { class: 'sub' }, '未填') },
          { title: '未提交', width: '78px', align: 'right', mono: true, render: r => r.pending },
          { title: '需重评', width: '78px', align: 'right', mono: true, render: r => (r.recheck ? pill(String(r.recheck), 'danger') : '0') },
          { title: '合计分配', width: '86px', align: 'right', mono: true, render: r => r.assigned },
        ], rows, empty: '本届次没有未评完的专家',
      }));
  }

  /**
   * 定时提醒计划：默认只有一条（评审结束前 48 小时，随届次参数走），
   * 管理员可以再叠任意多个独立时间点；同一条只发一次，同轮里一个人也只收一条。
   */
  async function openPlans() {
    const body = h('div');
    const m = modal({ title: '定时提醒计划', size: 'wide', body,
      footer: h('div', { class: 'row between' },
        h('span', { class: 'sub' }, '到点自动发给"还没评完的人"；停用不删除历史，已发出的提醒撤不回'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: () => m.close() }, '关闭'),
          h('button', { class: 'btn primary', onclick: addPlan }, '加一个提醒时间点'))) });
    async function load() {
      clear(body).append(h('div', { class: 'skel' }));
      let d;
      try { d = await api.get('/api/dashboard/plans', { batch_id: ctx.store.batchId }); }
      catch (e) { if (body.isConnected) clear(body).append(note(`读取失败：${e.message}`, 'danger')); return; }
      /* L-14：弹层可能已被 Esc/遮罩关掉——节点已卸载就不往里写 */
      if (!body.isConnected) return;
      const ch = d.channel || {};
      const STATE = { waiting: ['待发', 'blue'], sent: ['已发送', 'ok'], off: ['已停用', 'grey'], overdue: ['到点未发', 'warn'] };
      clear(body).append(
        note(h('div', {},
          h('b', {}, ch.configured ? `短信通道已配置（${ch.sign_name || '签名未填'}）` : '短信通道未配置：定时提醒只发站内'),
          h('div', { class: 'sub' }, ch.reason || (ch.configured ? '缺手机号的专家会自动跳过并记在计划备注里' : '配好 SMS_SECRET_ID 等环境变量后即自动一起发短信'))),
          ch.configured ? 'ok' : 'warn'),
        table({
          compact: true, rowKey: r => r.id,
          columns: [
            { title: '提醒时间', mono: true, nowrap: true, render: p => fmtDT(p.at_time) },
            { title: '来源', width: '110px', render: p => (p.kind === 'default' ? tag('内置·截止前', 'blue') : tag('自定义', 'plain')) },
            { title: '说明', render: p => p.label || (p.kind === 'default' ? '评审结束前固定提前量（届次参数可改）' : '—') },
            { title: '状态', width: '92px', render: p => pill(...(STATE[p.state] || [p.state, 'grey'])) },
            { title: '发给', width: '70px', align: 'right', mono: true, render: p => (p.state === 'sent' ? `${p.sent_to} 人` : '—') },
            { title: '回执', render: p => h('span', { class: 'sub' }, p.sent_at ? `${fmtDT(p.sent_at)} · ${p.note || '—'}` : p.note || '—') },
            { title: '', width: '150px', render: p => h('div', { class: 'ops' },
              h('button', { class: 'btn sm ghost', onclick: () => toggle(p) }, p.enabled ? '停用' : '启用'),
              p.kind === 'default' ? null
                : h('button', { class: 'btn sm ghost', onclick: () => remove(p) }, '删除')) },
          ],
          rows: d.plans || [], empty: '还没有提醒计划',
        }),
        h('div', { class: 'sub mt4' }, '内置那条来自届次参数「截止前提醒提前小时数」：填 0 就不发，改数值它就跟着改；自定义的时间点与它互不干扰。'));
    }
    function addPlan() {
      formModal({
        title: '加一个提醒时间点', submitText: '加入计划',
        intro: h('div', {}, '到点时只发给"还没评完的人"，已经交分的打扰不到。',
          h('div', { class: 'sub' }, '同一轮里多条计划同时到点，一个人也只收一条。')),
        fields: [
          { name: 'at_time', label: '提醒时间', type: 'datetime', required: true, colspan: true,
            hint: '例如 2026-11-15 18:00；要选到"过去"也可以，系统会在下一次心跳补发一次' },
          { name: 'label', label: '备注（可留空）', type: 'text', colspan: true, placeholder: '例如：给还没交分的老师最后一次提醒' },
        ],
        onSubmit: async v => {
          await api.post('/api/dashboard/plans', { batch_id: ctx.store.batchId, at_time: v.at_time, label: v.label });
          toastOk('已加入定时提醒');
          load(); loadPlanBrief();
        },
      });
    }
    async function toggle(p) {
      try {
        await api.put(`/api/dashboard/plans/${p.id}/toggle`, { enabled: !p.enabled });
        toastOk(p.enabled ? '已停用该条提醒' : '已启用该条提醒');
        load(); loadPlanBrief();
      } catch (e) { toastErr(e.message); }
    }
    async function remove(p) {
      const sent = p.state === 'sent';
      if (!await confirmBox({ title: '删除提醒计划', okText: '删除', danger: true,
        message: sent ? `这条已于 ${fmtDT(p.sent_at)} 发给 ${p.sent_to} 位专家。删除计划不会撤回已发出的提醒，专家收件箱里的内容仍在。`
          : `确定删除「${fmtDT(p.at_time)}」这条还没发送的提醒吗？`,
        detail: sent ? '已发出的提醒撤不回；删除只是不再重复发。' : '' })) return;
      try {
        await api.del(`/api/dashboard/plans/${p.id}${sent ? '?confirm=1' : ''}`);
        toastOk('已删除该条提醒计划');
        load(); loadPlanBrief();
      } catch (e) { toastErr(e.message); }
    }
    load();
  }

  async function remindAll() {
    if (!await confirmBox({ title: '一键催办', message: `将向本届次所有未完成评审的专家发送站内提醒，是否继续？`, okText: '发送催办' })) return;
    try { const r = await api.post('/api/dashboard/remind', { batch_id: ctx.store.batchId }); toast(`已催办 ${r.reminded} 位专家`, 'ok'); }
    catch (e) { toastErr(e.message); }
  }
  async function remindOne(e) {
    try { await api.post('/api/dashboard/remind', { batch_id: ctx.store.batchId, expert_ids: [e.id] }); toast(`已催办 ${e.name}`, 'ok'); }
    catch (err) { toastErr(err.message); }
  }
  return wrap;
}

const byStatus = (o, k) => Number(o[k] || 0);
/** 看板上的状态既可能是届次状态也可能是评审对象状态（如按状态统计），两种字典都取自服务端域字典 */
function statusLabel(s) { return BATCH_LABEL[s] || PROJ_LABEL[s] || s; }
const actionLabel = auditActionLabel;
