/** 管理员与权限：仅超级管理员可新建、停用部门管理员、重置口令及查看初始口令。 */
import { api } from '../api.js';
import { h, card, table, pill, note, fmtDT, toast, toastOk, toastErr, modal, formModal, confirmBox, debounce } from '../ui.js';
import { adminOnlyDenial, roleLabel } from '../domain.js';

export const title = '管理员与权限';
const STATUS_LABEL = { active: '启用', disabled: '停用' };

export async function render(ctx) {
  const denial = adminOnlyDenial(ctx.store.user, 'admins');
  if (denial) return h('div', { class: 'permission-page' }, h('div', { class: 'card' },
    h('div', { class: 'card-bd' }, h('h3', {}, '无权限访问管理员与权限'), h('p', { class: 'sub' }, denial),
      h('button', { class: 'btn', onclick: () => ctx.go('dashboard') }, '返回看板'))));

  const wrap = h('div');
  const listHost = h('div');
  const kwEl = h('input', { type: 'search', placeholder: '姓名 / 登录账号 / 部门' });
  const roleEl = h('select', {},
    h('option', { value: '' }, '全部角色'), h('option', { value: 'admin' }, '超级管理员'),
    h('option', { value: 'department_admin' }, '部门管理员'));
  const statusEl = h('select', {},
    h('option', { value: '' }, '全部状态'), h('option', { value: 'active' }, '启用'), h('option', { value: 'disabled' }, '停用'));
  let q = { kw: '', role: '', status: '' };
  let requestGen = 0;

  wrap.append(card(null, h('div', { class: 'list-toolbar' },
    h('div', { class: 'filter-grid' }, kwEl, roleEl, statusEl,
      h('button', { class: 'btn', onclick: resetFilters }, '重置条件')),
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: createAdmin }, '新建部门管理员')))));
  wrap.append(note('超级管理员拥有全部权限；部门管理员只能访问被分配的届次。初始口令仅在创建、重置或主动查看时展示，请妥善转交。', 'warn'));
  wrap.append(listHost);
  kwEl.addEventListener('input', debounce(() => { q.kw = kwEl.value.trim(); refresh(); }, 300));
  roleEl.addEventListener('change', () => { q.role = roleEl.value; refresh(); });
  statusEl.addEventListener('change', () => { q.status = statusEl.value; refresh(); });
  refresh();
  return wrap;

  function resetFilters() {
    q = { kw: '', role: '', status: '' };
    kwEl.value = roleEl.value = statusEl.value = '';
    refresh();
  }

  async function refresh() {
    const gen = ++requestGen;
    listHost.replaceChildren(card('管理员账号', h('div', { class: 'skel' })));
    try {
      const d = await api.get('/api/admins');
      if (gen !== requestGen) return;
      const all = d.admins || [];
      const kw = q.kw.toLowerCase();
      const rows = all.filter(a => (!q.role || a.role === q.role) && (!q.status || a.status === q.status)
        && (!kw || [a.name, a.login_name, a.department_name].some(v => String(v || '').toLowerCase().includes(kw))));
      const departments = all.filter(a => a.role === 'department_admin');
      listHost.replaceChildren(h('div', { class: 'grid c3', style: { marginBottom: '16px' } },
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '部门管理员'), h('div', { class: 'v' }, departments.length),
          h('div', { class: 'd' }, `启用 ${departments.filter(a => a.status === 'active').length} 人`)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '已分配管辖关系'), h('div', { class: 'v' },
          departments.reduce((n, a) => n + Number(a.managed_batches || 0), 0)), h('div', { class: 'd' }, '在届次页按届次调整')),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '当前筛选'), h('div', { class: 'v' }, rows.length),
          h('div', { class: 'd' }, `账号总数 ${all.length}`))),
      card(`管理员账号（${rows.length}）`, table({
        className: 'admin-tbl', compact: true, rows, empty: '没有符合条件的管理员账号',
        columns: [
          { title: '姓名', width: '110px', render: a => h('b', {}, a.name) },
          { title: '登录账号', key: 'login_name', width: '140px', mono: true, nowrap: true },
          { title: '角色', width: '130px', render: a => pill(roleLabel(a.role), a.role === 'admin' ? 'blue' : 'grey') },
          { title: '所属部门', width: '170px', render: a => a.department_name || '—' },
          { title: '状态', width: '90px', align: 'center', render: a => pill(STATUS_LABEL[a.status] || a.status, a.status === 'active' ? 'ok' : 'grey') },
          { title: '管辖届次', width: '90px', mono: true, align: 'right', render: a => a.role === 'admin' ? '全部' : Number(a.managed_batches || 0) },
          { title: '最后登录', width: '160px', render: a => fmtDT(a.last_login_at) },
          { title: '操作', width: '336px', render: a => a.role === 'admin'
            ? h('span', { class: 'sub' }, '系统超级管理员')
            : h('div', { class: 'ops' },
              h('button', { class: 'btn sm ghost', onclick: () => editAdmin(a) }, '编辑'),
              h('button', { class: 'btn sm ghost', onclick: () => viewCredential(a) }, '初始口令'),
              h('button', { class: 'btn sm ghost', onclick: () => resetPassword(a) }, '重置口令'),
              h('button', { class: `btn sm ghost ${a.status === 'active' ? 'danger' : ''}`, onclick: () => changeStatus(a) }, a.status === 'active' ? '停用' : '启用')) },
        ],
      }), { sub: '管辖届次请在「届次与参数 → 管辖管理员」中设置' }));
    } catch (e) {
      if (gen !== requestGen) return;
      listHost.replaceChildren(card('管理员账号', h('div', {}, note(`管理员列表加载失败：${e.message}`, 'danger'),
        h('button', { class: 'btn sm mt4', onclick: refresh }, '重新加载'))));
      toastErr(e.message);
    }
  }

  function createAdmin() {
    formModal({
      title: '新建部门管理员', size: 'wide',
      intro: '创建后自动获得一个初始口令；该账号仅能访问超管分配的管辖届次。',
      fields: [
        { name: 'login_name', label: '登录账号', required: true, placeholder: '至少 3 位，全局唯一' },
        { name: 'name', label: '管理员姓名', required: true },
        { name: 'department_name', label: '所属部门', required: true, colspan: true },
      ],
      submitText: '创建账号',
      onSubmit: async v => {
        const r = await api.idem('/api/admins', {
          login_name: String(v.login_name || '').trim(), name: String(v.name || '').trim(),
          department_name: String(v.department_name || '').trim(),
        });
        refresh();
        showInitialPassword(r.name, r.initial_password, '账号已创建，请将初始口令转交本人；首次登录后应修改口令。');
      },
    });
  }

  function editAdmin(a) {
    formModal({
      title: `编辑部门管理员：${a.name}`, size: 'wide',
      intro: '登录账号不可修改；管辖届次请在届次页单独设置。',
      fields: [
        { name: 'login_name', label: '登录账号', value: a.login_name, disabled: true },
        { name: 'name', label: '管理员姓名', required: true, value: a.name },
        { name: 'department_name', label: '所属部门', required: true, value: a.department_name || '', colspan: true },
      ],
      submitText: '保存资料',
      onSubmit: async v => {
        await api.patch(`/api/admins/${encodeURIComponent(a.id)}`, {
          name: String(v.name || '').trim(), department_name: String(v.department_name || '').trim(),
        });
        toastOk('部门管理员资料已更新');
        refresh();
      },
    });
  }

  async function changeStatus(a) {
    const to = a.status === 'active' ? 'disabled' : 'active';
    if (!await confirmBox({
      title: to === 'disabled' ? '停用部门管理员' : '启用部门管理员',
      okText: to === 'disabled' ? '确认停用' : '确认启用', danger: to === 'disabled',
      message: `确认${to === 'disabled' ? '停用' : '启用'}「${a.name}（${a.login_name}）」？`,
      detail: to === 'disabled' ? '停用后该账号无法登录，已有管辖关系与评审数据保留。' : '启用后该账号可重新登录，并继续访问已分配的管辖届次。',
    })) return;
    try {
      await api.patch(`/api/admins/${encodeURIComponent(a.id)}`, { status: to });
      toastOk(`已${to === 'disabled' ? '停用' : '启用'}「${a.name}」`);
      refresh();
    } catch (e) { toastErr(e.message); }
  }

  function resetPassword(a) {
    formModal({
      title: `重置部门管理员口令：${a.name}`,
      intro: '系统将生成新的随机初始口令，原口令立即失效。请妥善转交并提醒本人登录后修改。',
      fields: [], submitText: '确认重置',
      onSubmit: async () => {
        const r = await api.idem(`/api/admins/${encodeURIComponent(a.id)}/reset-password`, {});
        refresh();
        showInitialPassword(a.name, r.initial_password, '口令已重置，原口令已失效；本人首次登录须修改口令。');
      },
    });
  }

  async function viewCredential(a) {
    try {
      const d = await api.get(`/api/admins/${encodeURIComponent(a.id)}/credential`);
      const c = d.credential || {};
      const input = h('input', { type: 'text', readonly: true, value: c.password || '',
        style: { fontFamily: 'var(--mono)', fontSize: '16px', textAlign: 'center' } });
      const m = modal({
        title: `登录凭据 · ${c.name || a.name}`,
        body: h('div', {}, h('div', { class: 'kv' },
          h('div', { class: 'k' }, '登录账号'), h('div', { class: 'mono' }, c.login_name || a.login_name),
          h('div', { class: 'k' }, '所属部门'), h('div', {}, a.department_name || '—')),
          c.password_visible ? h('div', { class: 'field mt4' }, h('label', {}, '初始口令'), input) : null,
          note(c.note || (c.password_visible ? '这是系统保留的初始口令，请妥善保管。' : '本人已修改口令，无法查看原口令。'), c.password_visible ? 'warn' : '')),
        footer: h('div', { class: 'row end' },
          c.password_visible ? h('button', { class: 'btn', onclick: () => copyPassword(c.password, input) }, '复制口令') : null,
          c.password_visible ? null : h('button', { class: 'btn', onclick: () => { m.close(); resetPassword(a); } }, '重置口令'),
          h('button', { class: 'btn primary', onclick: () => m.close() }, '关闭')),
      });
    } catch (e) { toastErr(e.message || '初始口令读取失败'); }
  }

  function showInitialPassword(name, password, message) {
    const input = h('input', { type: 'text', readonly: true, value: password || '',
      style: { fontFamily: 'var(--mono)', fontSize: '16px', textAlign: 'center' } });
    const m = modal({
      title: `部门管理员「${name}」登录凭据`,
      body: h('div', {}, note(message, 'warn'),
        h('div', { class: 'field mt4' }, h('label', {}, '初始口令'), input),
        h('div', { class: 'sub' }, '口令只在本弹层展示，关闭后请使用「初始口令」按钮重新查看；本人改密后不可解密。')),
      footer: h('div', { class: 'row end' },
        h('button', { class: 'btn', onclick: () => copyPassword(password, input) }, '复制口令'),
        h('button', { class: 'btn primary', onclick: () => m.close() }, '完成')),
    });
  }

  async function copyPassword(password, input) {
    try {
      await navigator.clipboard.writeText(password || '');
      toastOk('初始口令已复制到剪贴板');
    } catch {
      input?.focus(); input?.select();
      toast('浏览器未授权剪贴板，口令已选中，请按 Ctrl+C 复制', 'warn', 5200);
    }
  }
}
