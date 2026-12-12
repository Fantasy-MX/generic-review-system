/** 专家管理：账号建号、资料维护、启停与口令重置（管理员建号，不开放注册） */
import { api } from '../api.js';
import { pwdHintText } from '../pwd.js';
import { adminOnlyDenial } from '../domain.js';
import { h, card, table, tag, pill, note, fmtDT, toast, toastOk, toastErr, modal, formModal, confirmBox, pager, debounce } from '../ui.js';

export const title = '专家管理';

const STATUS_LABEL = { active: '启用', disabled: '停用' };
const splitLines = s => String(s ?? '').split(/[\r\n]+/).map(x => x.trim()).filter(Boolean);

/**
 * 口令状态的两种说法（第 16 项）。状态由服务端一处判定并随列表下发（`pwd_state`，
 * 判据在 `server/modules/expert.routes.mjs` 的 `pwdStateOf()`），这里只按状态取文案，**界面不自己算**。
 * 原先两种情况共用 `must_change_pwd` 一个布尔、统一写「需首次改密」，管理员看着是一件事、
 * 要办的其实是两件：前者是催本人首登换一次，后者是按口令有效期制度重发口令。
 */
const PWD_STATE_TAG = {
  never_changed: { text: '未换初始口令', tone: 'warn' },
  expired: { text: '口令已过期', tone: 'danger' },
};
/* 列表里的列宽有限：完整说法放 title 与表下图例，列表内用等长缩写，避免标签把自己撑出列外 */
const PWD_STATE_SHORT = { never_changed: '未换口令', expired: '口令过期' };
/** 到期到底拦不拦人，判据是 `ENFORCE_PWD_CHANGE`（默认关），由服务端随列表下发，界面不猜 */
function pwdTip(state, policy) {
  if (!state || state === 'ok') return '';
  const age = policy?.max_age_days > 0 ? `口令有效期 ${policy.max_age_days} 天` : '本环境未设口令有效期（不强制更换）';
  const gate = policy?.enforce_change
    ? '当前已开启强制改密：这类账号的业务接口一律被拦，必须先改密才能继续'
    : '当前未开启强制改密：仍可正常登录并继续评审，系统只在每个会话提醒一次，不会把人挡在打分之外';
  return `${state === 'expired' ? '本人换过口令，但按制度已到期，需重新换一次' : '仍是管理员建号或重置时发出的初始口令，本人还没换过'}。${age}；${gate}。`;
}
/** 带说明的口令状态标签（无状态就不占位） */
function pwdTag(state, policy, short = false) {
  const t = PWD_STATE_TAG[state];
  if (!t) return null;
  const el = tag(short ? PWD_STATE_SHORT[state] || t.text : t.text, t.tone);
  el.title = pwdTip(state, policy);
  return el;
}
/**
 * 表尾图例：两种说法的差别必须不靠鼠标悬停也读得出来，
 * 并把"到期只置标记、拦不拦由 ENFORCE_PWD_CHANGE 决定（默认关）"这条口径如实写明——
 * 不能写得像被禁止评审，那是另一回事（需求方 2026-10-20 定的现场口径）。
 */
function pwdLegend(policy) {
  const age = policy?.max_age_days > 0 ? `口令有效期 ${policy.max_age_days} 天` : '本环境未设口令有效期（不强制更换）';
  const gate = policy?.enforce_change
    ? '当前已开启强制改密：这两类账号必须先改密，业务接口才会放行。'
    : '当前未开启强制改密：到期只把账号标出来，不拦登录也不拦打分，仍可继续评审。';
  return note(h('div', {},
    h('b', {}, '未换初始口令'), '＝仍是管理员建号或重置时发出的那份口令，本人一次都没换过；',
    h('b', {}, '口令已过期'), '＝本人换过，但按有效期制度已到期，需再换一次。', `${age}；${gate}`), 'warn');
}
/** 凭据弹层里的同一套状态（判据仍是服务端的 `pwd_state`，只是换成 pill 形态） */
function credPwdPill(state, policy) {
  const t = PWD_STATE_TAG[state];
  const el = t ? pill(t.text, t.tone) : pill('已自设且未到期', 'ok');
  el.title = pwdTip(state, policy) || '本人已把口令换成自己的，且未到期，不需要处理。';
  return el;
}

/**
 * 列表里的长文本统一"两行截断 + 悬停看全"：
 * 固定列宽下既不许把单位/学科方向压成一字一行，也不许一段长文字把整行撑到 5~6 行。
 * 完整内容仍可悬停 title 查看，或点「编辑资料」在弹层里看。
 */
function clampCell(text) {
  const s = String(text ?? '').trim();
  return s ? h('div', { class: 'clamp-2', title: s }, s) : '—';
}
/**
 * 学科方向常写成「一级学科（二级方向…）/一级学科（…）」。
 * 列表只露一级学科名（最多两个 + 其余计数），完整写法进 title——
 * 直接把整串铺在 120px 列里会折成 5~7 行，既撑高表格又挤掉别的列。
 */
function disciplineCell(text) {
  const full = String(text ?? '').trim();
  if (!full) return '—';
  const parts = [];
  let buf = '';
  let depth = 0;
  for (const ch of full) {
    if (ch === '（' || ch === '(') depth += 1;
    else if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '/' && depth === 0) { if (buf.trim()) parts.push(buf.trim()); buf = ''; continue; }
    buf += ch;
  }
  if (buf.trim()) parts.push(buf.trim());
  const names = parts.map(x => x.split(/[（(]/)[0].trim()).filter(Boolean);
  const brief = names.length
    ? (names.length <= 2 ? names.join(' / ') : `${names.slice(0, 2).join(' / ')} 等 ${names.length} 个方向`)
    : full;
  return h('div', { class: 'clamp-2', title: full }, brief);
}

export async function render(ctx) {
  const denial = adminOnlyDenial(ctx.store.user, 'experts');
  if (denial) return h('div', { class: 'permission-page' }, h('div', { class: 'card' },
    h('div', { class: 'card-bd' }, h('h3', {}, '无权限访问专家管理'), h('p', { class: 'sub' }, denial),
      h('button', { class: 'btn', onclick: () => ctx.go('dashboard') }, '返回看板'))));
  const wrap = h('div');
  const q = { kw: '', discipline: '', status: '', page: 1, size: 50, sort: 'created_at', dir: 'desc' };
  const listHost = h('div');
  let requestGen = 0;                       // 与日志页一致：旧筛选响应不能覆盖新名单
  let disciplines = [];
  let pwdPolicy = null;      // 服务端下发的口令口径（有效期天数 + 强制改密闸开没开），只用于把文案写如实
  const panelsOf = {};   // expert_id -> [评审组名称]
  let panelsFailed = false;  // 概览接口失败：该列显示 — 并说明读取失败，不能伪装成"未进组名单"
  try { disciplines = (await api.get('/api/experts/disciplines')).disciplines || []; }
  catch (e) { toastErr(e.message); }
  if (ctx.store.batchId) {
    try {
      const ov = await api.get('/api/assign/groups-overview', { batch_id: ctx.store.batchId });
      (ov.groups || []).forEach(g => (g.panel || []).forEach(p => {
        if (!panelsOf[p.expert_id]) panelsOf[p.expert_id] = [];
        panelsOf[p.expert_id].push(g.name);
      }));
    } catch (e) { panelsFailed = true; toastErr(`评委名单概览读取失败：${e.message}`); }
  }

  const kwEl = h('input', { type: 'search', placeholder: '姓名 / 登录账号 / 单位' });
  kwEl.addEventListener('input', debounce(() => { q.kw = kwEl.value.trim(); q.page = 1; refresh(); }, 320));
  const discEl = h('select', { onchange: e => { q.discipline = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部学科方向'), ...disciplines.map(d => h('option', { value: d }, d)));
  const statusEl = h('select', { onchange: e => { q.status = e.target.value; q.page = 1; refresh(); } },
    h('option', { value: '' }, '全部状态'), h('option', { value: 'active' }, '启用'), h('option', { value: 'disabled' }, '停用'));

  if (!ctx.store.batchId) wrap.append(note('未选择届次，下表任务数为全部届次合计。', 'warn'));

  wrap.append(card(null, h('div', { class: 'list-toolbar' },
    h('div', { class: 'filter-grid' }, kwEl, discEl, statusEl,
      h('button', { class: 'btn', onclick: () => { q.kw = kwEl.value = ''; q.discipline = discEl.value = ''; q.status = statusEl.value = ''; q.page = 1; refresh(); } }, '重置条件')),
    h('div', { class: 'row' },
      h('button', { class: 'btn sm', onclick: () => batchCreate() }, '批量建号'),
      h('button', { class: 'btn primary sm', onclick: () => createOne() }, '新建专家')))));
  wrap.append(listHost);
  refresh();
  return wrap;

  async function refresh() {
    const gen = ++requestGen;
    const query = { kw: q.kw, discipline: q.discipline, status: q.status, page: q.page, size: q.size, sort: q.sort, dir: q.dir };
    if (ctx.store.batchId) query.batch_id = ctx.store.batchId;
    listHost.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'card-bd' }, h('div', { class: 'skel' }))));
    try {
      const d = await api.get('/api/experts', query);
      if (gen !== requestGen) return;
      const rows = d.experts || [];
      pwdPolicy = d.pwd_policy || null;
      /* 列宽逐列给值 + 固定布局（.expert-tbl）：宽度不再被最长的一段文字（原先的「职称」长文本
         以 nowrap 撑出 570px）抢走，汉字列也不会被自动布局压成一字一行。
         可折行的自由文本一律两行截断（.clamp-2），完整内容进 title；短列保持 nowrap + 省略号。
         列宽合计 = 1418px，与 .tbl-fit 的 min-width 一致：装不下时整表横向滚动。 */
      const cols = [
        { title: '姓名', width: '90px', nowrap: true, sortName: 'name', render: e => h('div', { class: 'name-cell' },
          h('b', {}, e.name), pwdTag(e.pwd_state, pwdPolicy, true)) },
        { title: '登录账号', key: 'login_name', sortName: 'login_name', width: '94px', mono: true, nowrap: true },
        { title: '单位', width: '130px', sortName: 'org_name', render: e => clampCell(e.org_name) },
        { title: '学科方向', width: '96px', sortName: 'discipline', render: e => disciplineCell(e.discipline) },
        { title: '职称', width: '132px', sortName: 'title', render: e => clampCell(e.title) },
        { title: '状态', width: '78px', nowrap: true, align: 'center', sortName: 'status', render: e => pill(STATUS_LABEL[e.status] || e.status, e.status === 'active' ? 'ok' : 'grey') },
        { title: '所属评审组', width: '162px', sortable: false, render: e => {
          const gs = panelsOf[e.id] || [];
          if (!ctx.store.batchId) return h('span', { class: 'sub' }, '—');
          /* 概览取数失败时不能落成"未进组名单"——那等于把所有专家都标错，比空着更难发现 */
          if (panelsFailed) return h('span', { class: 'sub', title: '评审组名单读取失败，请刷新重试' }, '—');
          return gs.length
            ? h('div', { class: 'group-tags' }, ...gs.map(n => { const t = tag(n, 'blue'); t.title = n; return t; }))
            : h('span', { class: 'sub' }, '未进组名单');
        } },
        { title: '任务数', width: '74px', mono: true, align: 'right', sortName: 'task_count', render: e => e.task_count },
        { title: '已提交', width: '76px', mono: true, align: 'right', sortName: 'submitted_count', render: e => e.submitted_count },
        { title: '需重评', width: '66px', mono: true, align: 'right', sortName: 'recheck_count', render: e => Number(e.recheck_count) ? pill(String(e.recheck_count), 'danger') : '0' },
        { title: '回避单位', width: '96px', sortable: false, render: e => (e.avoid_orgs || []).length
          ? h('span', { title: (e.avoid_orgs || []).join('、') }, `${(e.avoid_orgs || []).slice(0, 2).join('、')}${(e.avoid_orgs || []).length > 2 ? ` 等 ${e.avoid_orgs.length} 个` : ''}`)
          : '—' },
        { title: '最后登录', width: '110px', sortName: 'last_login_at', render: e => fmtDT(e.last_login_at) },
        { title: '操作', width: '230px', render: e => h('div', { class: 'ops' },
          h('button', { class: 'btn sm ghost', title: '编辑专家资料', 'aria-label': '编辑专家资料', onclick: () => editOne(e) }, '编辑'),
          h('button', { class: 'btn sm ghost', title: '查看登录密码', 'aria-label': '查看登录密码', onclick: () => viewCred(e) }, '密码'),
          h('button', { class: `btn sm ghost ${e.status === 'active' ? 'danger' : ''}`, title: e.status === 'active' ? '停用账号' : '启用账号', 'aria-label': e.status === 'active' ? '停用账号' : '启用账号', onclick: () => changeStatus(e) }, e.status === 'active' ? '停用' : '启用'),
          h('button', { class: 'btn sm ghost', title: '重置登录密码', 'aria-label': '重置登录密码', onclick: () => resetPwd(e) }, '重置'),
          h('button', { class: 'btn sm ghost danger', disabled: !e.deletable,
            title: e.deletable ? '删除该专家账号（尚未提交过评分）' : (e.delete_block || '已提交过评分，只能停用'),
            'aria-label': e.deletable ? '删除专家账号' : `不能删除：${e.delete_block || '已提交过评分'}`,
            onclick: () => deleteExpert(e) }, '删')) },
      ];
      listHost.replaceChildren(card(`专家名单（共 ${d.total} 人）`, table({ columns: cols, rows, compact: true, className: 'ops-wrap tbl-fit expert-tbl', rowKey: 'id', sortable: true,
        sortKey: q.sort, sortDir: q.dir,
        onSort: ({ key, dir }) => {
          q.sort = dir ? (key || 'created_at') : 'created_at';
          q.dir = dir || 'desc';
          q.page = 1;
          refresh();
        },
        empty: '没有符合条件的专家' }),
        { sub: `第 ${d.page} 页 · 每页 ${d.size} 条` }), pwdLegend(pwdPolicy), pager({ page: d.page, size: d.size, total: d.total, onPage: p => { q.page = p; refresh(); } }));
    } catch (e) {
      if (gen !== requestGen) return;
      listHost.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'card-bd' },
        note(`专家列表加载失败：${e.message}`, 'danger'),
        h('button', { class: 'btn sm mt4', onclick: () => refresh() }, '按当前条件重试'))));
      toastErr(e.message);
    }
  }

  /* ---------------- 新建 ---------------- */
  function createOne() {
    formModal({
      title: '新建专家账号', size: 'wide',
      fields: [
        { name: 'login_name', label: '登录账号', required: true, hint: '至少 3 位，全局唯一', placeholder: '如 zgj1006' },
        { name: 'name', label: '专家姓名', required: true },
        { name: 'org_name', label: '工作单位' },
        { name: 'discipline', label: '学科方向', hint: disciplines.length ? `已有方向：${disciplines.join('、')}` : '' },
        { name: 'title', label: '职称' },
        { name: 'phone', label: '联系电话' },
        { name: 'email', label: '电子邮箱' },
        { name: 'avoid_orgs', label: '回避单位（每行一个）', type: 'textarea', rows: 3, colspan: true, hint: '命中单位或完成人的评审对象不派发' },
      ],
      submitText: '创建账号',
      onSubmit: async v => {
        const r = await api.idem('/api/experts', {
          login_name: v.login_name, name: v.name, org_name: v.org_name, discipline: v.discipline,
          title: v.title, phone: v.phone, email: v.email, avoid_orgs: splitLines(v.avoid_orgs),
        });
        refresh();
        showPwd(v.name, r.initial_password, r.notice);
      },
    });
  }

  function batchCreate() {
    formModal({
      title: '批量建号', size: 'wide',
      intro: '每行一位专家，格式：账号,姓名,单位,学科方向（逗号支持中英文）。',
      fields: [{ name: 'text', label: '专家名单', type: 'textarea', rows: 12, required: true, colspan: true,
        placeholder: 'zgj1006,赵国杰,东南大学教务处,新工科与产教融合\nlsy1007,李书雅,华中科技大学教科院,教师发展与教学评价' }],
      submitText: '批量创建',
      onSubmit: async v => {
        const experts = splitLines(v.text).map(line => {
          const p = line.split(/[,，\t]/).map(s => s.trim());
          return { login_name: p[0], name: p[1], org_name: p[2] || '', discipline: p[3] || '' };
        });
        if (!experts.length) throw new Error('请至少填写一行专家名单');
        const bad = experts.findIndex(x => !x.login_name || !x.name);
        if (bad >= 0) throw new Error(`第 ${bad + 1} 行缺少账号或姓名（格式：账号,姓名,单位,学科方向）`);
        const r = await api.idem('/api/experts/batch', { experts });
        refresh();
        const m = modal({ title: `批量建号结果：成功 ${(r.created || []).length} 人，失败 ${(r.failed || []).length} 人`, size: 'wide',
          body: h('div', {},
            note('初始密码可在专家列表「查看密码」中再次取得', 'warn'),
            h('h4', { style: { margin: '4px 0 6px' } }, '已成功创建'),
            table({ compact: true, empty: '无', columns: [
              { title: '登录账号', key: 'login_name', mono: true },
              { title: '姓名', key: 'name' },
              { title: '初始密码', mono: true, render: c => h('b', {}, c.initial_password || '—') }], rows: r.created || [] }),
            (r.failed || []).length ? h('div', {}, h('h4', { style: { margin: '14px 0 6px' } }, '未创建'),
              table({ compact: true, columns: [{ title: '登录账号', key: 'login_name', mono: true }, { title: '原因', render: f => h('span', { class: 'err-text' }, f.error) }], rows: r.failed })) : null),
          footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '已转交，关闭')) });
      },
    });
  }

  function showPwd(name, pwd, noticeText) {
    const inp = h('input', { type: 'text', readonly: true, value: pwd || '',
      style: { fontFamily: 'var(--mono)', fontSize: '16px', textAlign: 'center' } });
    const m = modal({ title: `专家「${name}」账号已创建`,
      body: h('div', {},
        noticeText ? note(noticeText) : null,
        pwd ? h('div', { class: 'field' }, h('label', {}, '初始密码'), inp) : null,
        pwd ? note('请转交本人，并尽快换成自己的口令（名单上的标记见表下说明）') : null),
      footer: h('div', { class: 'row between' },
        h('span', { class: 'sub' }, ''),
        h('div', { class: 'row' },
          pwd ? h('button', { class: 'btn', onclick: () => copyPwd(pwd, inp) }, '复制初始密码') : null,
          h('button', { class: 'btn primary', onclick: () => m.close() }, '完成'))) });
  }

  async function copyPwd(pwd, inp) {
    try {
      await navigator.clipboard.writeText(pwd);
      toastOk('初始密码已复制到剪贴板');
    } catch (e) {
      if (inp) { inp.focus(); inp.select(); }
      toast('浏览器未授权剪贴板，密码已选中，请按 Ctrl+C 复制', 'warn', 5200);
    }
  }

  /**
   * 查看登录账号与初始口令（需求第 14 条：管理员可反复查看以便转交）。
   * 专家自行改密后系统不再持有可解口令，此时如实说明并引导走「重置密码」。
   */
  async function viewCred(e) {
    let c, credPolicy = pwdPolicy;
    try {
      const d = await api.get(`/api/experts/${e.id}/credential`);
      c = d.credential;
      credPolicy = d.pwd_policy || credPolicy;      // 服务端带着口径就按它说，没带就沿用列表那一份
    }
    catch (err) { toastErr(err.message || '读取登录凭据失败'); return; }
    const inp = h('input', { type: 'text', readonly: true, value: c.password || '',
      style: { fontFamily: 'var(--mono)', fontSize: '16px', textAlign: 'center' } });
    const m = modal({
      title: `登录凭据 · ${c.name}`,
      body: h('div', {},
        h('div', { class: 'kv' },
          h('div', { class: 'k' }, '登录账号'), h('div', {}, c.login_name),
          h('div', { class: 'k' }, '状态'), h('div', {}, pill(STATUS_LABEL[c.status] || c.status, c.status === 'active' ? 'ok' : 'grey')),
          /* 口令状态三种说法同样只读服务端的 pwd_state（判据与列表同一处），
             这里原先只有"须改密/已自设密码"两档，把"没换过"和"换过但到期"说成了同一件事 */
          h('div', { class: 'k' }, '口令状态'), h('div', {}, credPwdPill(c.pwd_state, credPolicy)),
          h('div', { class: 'k' }, '口令设置时间'), h('div', {}, fmtDT(c.pwd_updated_at)),
          h('div', { class: 'k' }, '最后登录'), h('div', {}, fmtDT(c.last_login_at))),
        c.password_visible
          ? h('div', { class: 'field', style: { marginTop: '12px' } }, h('label', {}, '初始口令'), inp)
          : null,
        note(c.note, c.password_visible ? '' : 'warn')),
      footer: h('div', { class: 'row between' }, h('span', { class: 'sub' }, ''),
        h('div', { class: 'row' },
          c.password_visible ? h('button', { class: 'btn', onclick: () => copyPwd(c.password, inp) }, '复制口令') : null,
          c.password_visible ? null : h('button', { class: 'btn', onclick: () => { m.close(); resetPwd(e); } }, '重置密码'),
          h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭'))),
    });
  }

  /* ---------------- 行内操作 ---------------- */
  function editOne(e) {
    formModal({
      title: `编辑专家资料：${e.name}`, size: 'wide',
      intro: '登录账号不可修改；变更回避单位不影响已派发任务。',
      fields: [
        { name: 'login_name', label: '登录账号', value: e.login_name, disabled: true },
        { name: 'name', label: '专家姓名', required: true, value: e.name },
        { name: 'org_name', label: '工作单位', value: e.org_name || '' },
        { name: 'discipline', label: '学科方向', value: e.discipline || '', hint: disciplines.length ? `已有方向：${disciplines.join('、')}` : '' },
        { name: 'title', label: '职称', value: e.title || '' },
        { name: 'phone', label: '联系电话', value: e.phone || '' },
        { name: 'email', label: '电子邮箱', value: e.email || '' },
        { name: 'avoid_orgs', label: '回避单位（每行一个）', type: 'textarea', rows: 3, colspan: true, value: (e.avoid_orgs || []).join('\n') },
      ],
      onSubmit: async v => {
        await api.patch(`/api/experts/${e.id}`, {
          name: v.name, org_name: v.org_name, discipline: v.discipline, title: v.title,
          phone: v.phone, email: v.email, avoid_orgs: splitLines(v.avoid_orgs),
        });
        toastOk('专家资料已更新');
        refresh();
      },
    });
  }

  async function changeStatus(e) {
    const to = e.status === 'active' ? 'disabled' : 'active';
    /* 停用闸门在服务端判的是**全局**未完成任务（不带届次过滤）。列表原本只有本届次的
       task_count，选了届次时会出现"界面显示 0 项未完成、不给勾强制停用，提交却 409 要求勾选"
       的死路，所以取 open_count（全局）与本届次差值里的较大者作为判据。 */
    const openGlobal = Number(e.open_count ?? 0);
    const openBatch = Math.max(0, Number(e.task_count || 0) - Number(e.submitted_count || 0));
    const open = Math.max(openGlobal, openBatch);
    if (to === 'active') {
      if (!await confirmBox({ title: '启用专家账号', okText: '启用',
        message: `确认启用「${e.name}（${e.login_name}）」？` })) return;
      return postStatus(e, to, false);
    }
    const openTip = ctx.store.batchId
      ? `该专家本届次尚有 ${openBatch} 项、全部届次合计 ${openGlobal || openBatch} 项未完成评审（含需重评）。`
      : `该专家当前尚有 ${open} 项未完成评审（含需重评）。`;
    const needForce = open > 0;
    let force = false;
    const cb = h('input', { type: 'checkbox', onchange: ev => { force = ev.target.checked; } });
    const confirmed = await new Promise(resolve => {
      /* Esc / 点遮罩关掉弹层也要给这个 Promise 一个结果：否则 await 永久挂起，
         管理员以为“停用没生效”，其实是确认框被关掉后什么都没发生。 */
      let settled = false;
      const done = v => { if (settled) return; settled = true; resolve(v); };
      const m = modal({ title: '停用专家账号',
        onClose: () => done(false),
        body: h('div', {},
          h('p', { style: { lineHeight: '1.8' } }, `确认停用「${e.name}（${e.login_name}）」？停用后该专家无法登录，已提交的评分结果保留。`),
          needForce ? note(h('div', {}, h('b', {}, openTip), '停用后其任务在重新派发时会被收回'), 'danger') : null,
          needForce ? h('div', { class: 'field' }, h('label', { class: 'check' }, cb, '我已确认影响范围，强制停用')) : null),
        footer: h('div', { class: 'row end' },
          h('button', { class: 'btn', onclick: () => { done(false); m.close(); } }, '取消'),
          h('button', { class: 'btn danger', onclick: () => {
            if (needForce && !force) { toast('该专家尚有未完成评审，请先勾选「强制停用」', 'warn'); return; }
            done(true); m.close();
          } }, '确认停用')) });
    });
    if (!confirmed) return;
    postStatus(e, to, needForce && force);
  }

  async function postStatus(e, to, force) {
    try {
      await api.idem(`/api/experts/${e.id}/status`, force ? { status: to, force: true } : { status: to });
      toastOk(`已${STATUS_LABEL[to]}「${e.name}」`);
      refresh();
    } catch (err) {
      /* 列表数据可能已经过期（别人刚给他派了任务）：服务端 409 时给一次真正的强制确认，
         而不是只弹一句"请勾选强制停用"却没有任何可勾的地方。 */
      if (err.status === 409 && !force && to === 'disabled' && /强制停用/.test(err.message || '')) {
        if (await confirmBox({ title: '强制停用专家账号', okText: '强制停用', danger: true, message: `${err.message}是否强制停用？` })) {
          return postStatus(e, to, true);
        }
        return;
      }
      toastErr(err.message);
    }
  }

  function resetPwd(e) {
    formModal({
      title: `重置登录密码：${e.name}`,
      intro: '留空自动生成随机密码；重置后原密码立即失效。',
      fields: [{ name: 'password', label: '新密码（可留空自动生成）', type: 'password', colspan: true, hint: pwdHintText('留空自动生成；手工指定需满足：') }],
      submitText: '重置密码',
      onSubmit: async v => {
        const r = await api.idem(`/api/experts/${e.id}/reset-password`, v.password ? { password: v.password } : {});
        refresh();
        showPwd(e.name, r.initial_password, v.password ? `已按指定密码重置「${e.login_name}」。` : '已生成新的初始密码，首次登录须改密');
      },
    });
  }

  /**
   * 删除专家：只对"从未真实提交过评分"的账号开放（服务端在 DELETE 事务内再核一次）。
   * 只被派过任务、只存过草稿的账号可以删；删除会连同未提交的任务、草稿与名单关系一起清掉。
   * 已提交过评分（含已撤回/历史版）的账号按钮禁用，title 写清只能停用的原因。
   */
  async function deleteExpert(e) {
    if (!e.deletable) { toast(e.delete_block || '该专家已提交过评分，只能停用', 'warn'); return; }
    if (!await confirmBox({
      title: '删除专家账号',
      danger: true,
      okText: '确认删除',
      message: `确认删除「${e.name}（${e.login_name}）」？`,
      detail: '该专家尚未提交过任何评分；删除后其未提交的任务、草稿与名单关系一并移除，不可恢复。若只是暂停参与评审，请改用「停用」。',
    })) return;
    try {
      await api.del(`/api/experts/${e.id}`, undefined, { idempotent: true });
      toastOk(`已删除专家「${e.name}」`);
      refresh();
    } catch (err) {
      toastErr(err.message || '删除失败');
      if (err.status === 409) refresh();      // 资格刚变化（比如刚提交了评分）：刷新让按钮状态跟上
    }
  }
}
