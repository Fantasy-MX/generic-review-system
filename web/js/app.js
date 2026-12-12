import { api } from './api.js';
import { h, $, clear, toast, toastOk, toastErr, formModal, modal, empty, fmtDT, esc, closeAllModals, debounce, icon } from './ui.js';
import { loadPwdPolicy, pwdHintText, validateNewPassword } from './pwd.js';
import { loadDomain, isSuperAdmin, isManagement, roleLabel } from './domain.js';
import { startVersionWatch } from './app-version.js';
import { splitHash, homeHash, dropAccountScopedHash, allowLeave } from './route.js';

const store = {
  user: null,
  batches: [],
  managed_batch_ids: [],
  batchId: localStorage.getItem('grs.batch') || '',
  pending: 0,
  reminderUnread: 0,
  adminTasks: [],
  autoAdvanced: [],
  sidebarMini: localStorage.getItem('grs.sidebar') === 'mini',   // 侧栏是否收成图标窄栏
  enforcePwdChange: false,     // 服务端下发的"没改口令就不给用"闸开不开（ENFORCE_PWD_CHANGE），界面不自己判
};

const NAV = {
  admin: [
    { group: '总览' },
    { key: 'dashboard', label: '看板', icon: 'dashboard' },
    { group: '评审准备' },
    { key: 'batches', label: '届次与参数', icon: 'calendar' },
    { key: 'review-types', label: '评审类型', icon: 'layers' },
    { key: 'projects', label: '评审对象', icon: 'folder' },
    { key: 'experts', label: '专家', icon: 'users' },
    { key: 'panel', label: '分组与评委', icon: 'panel' },
    { group: '评审执行' },
    { key: 'summary', label: '评分汇总', icon: 'chart' },
    { key: 'export', label: '导出', icon: 'download' },
    { key: 'audit', label: '日志', icon: 'history' },
    { group: '运维' },
    { key: 'backup', label: '备份与恢复', icon: 'shield' },
    { key: 'admins', label: '管理员与权限', icon: 'shield' },
  ],
  department_admin: [
    { group: '总览' },
    { key: 'dashboard', label: '看板', icon: 'dashboard' },
    { group: '评审准备' },
    { key: 'batches', label: '届次与参数', icon: 'calendar' },
    { key: 'projects', label: '评审对象', icon: 'folder' },
    { key: 'panel', label: '分组与评委', icon: 'panel' },
    { group: '评审执行' },
    { key: 'summary', label: '评分汇总', icon: 'chart' },
    { key: 'export', label: '导出', icon: 'download' },
    { key: 'audit', label: '日志', icon: 'history' },
  ],
  expert: [
    { group: '我的评审' },
    { key: 'mytasks', label: '待评列表', icon: 'tasks' },
    { key: 'grid', label: '汇总表打分', icon: 'table' },
  ],
};

const VIEWS = {
  dashboard: () => import('./views/dashboard.js'),
  batches: () => import('./views/batches.js'),
  'review-types': () => import('./views/review-types.js'),
  projects: () => import('./views/projects.js'),
  experts: () => import('./views/experts.js'),
  panel: () => import('./views/panel.js'),
  /* 旧路由别名：「评审分组」与「专家分配」已合并为「分组与评委」，保留 key 以免深链失效 */
  groups: () => import('./views/panel.js'),
  assign: () => import('./views/panel.js'),
  summary: () => import('./views/summary.js'),
  export: () => import('./views/export.js'),
  audit: () => import('./views/audit.js'),
  backup: () => import('./views/backup.js'),
  admins: () => import('./views/admins.js'),
  mytasks: () => import('./views/mytasks.js'),
  grid: () => import('./views/grid.js'),
  console: () => import('./views/console.js'),
};

export const ctx = {
  store,
  go: (key, params = {}) => {
    const q = new URLSearchParams(params).toString();
    location.hash = `#/${key}${q ? '?' + q : ''}`;
  },
  /* 换届也要经过离开守卫：专家在评分页填了还没暂存就想换届次，不能直接 render 把输入卸掉 */
  setBatch: async id => {
    if (id === store.batchId) return true;
    /* 管理端的下拉来自 /me，但公共 ctx 也可被视图调用：这里再核一次，防止把上下文切到管辖外届次。 */
    if (isManagement(store.user) && !store.batches.some(b => b.id === id)) {
      toast('无权访问该届次', 'warn');
      return false;
    }
    if (!(await allowLeave())) return false;
    store.batchId = id; localStorage.setItem('grs.batch', id); render();
    return true;
  },
  reload: () => loadMe().then(render),
  /** 提交/撤回评分后就地更新侧栏待办角标，避免整页重渲染打断评审 */
  setPending: n => { store.pending = Math.max(0, Number(n) || 0); paintPendingDot(); },
  syncPending: async () => { await loadMe(); paintPendingDot(); },
};

/** 只改角标本身，不动其它 DOM */
function paintPendingDot() {
  const dot = document.getElementById('pending-dot');
  if (!dot) return;
  dot.textContent = String(store.pending);
  dot.hidden = store.pending <= 0;
}

function paintReminderDot() {
  document.querySelectorAll('.bell-dot[data-reminder-dot]').forEach(dot => {
    dot.textContent = String(store.reminderUnread);
    dot.hidden = store.reminderUnread <= 0;
  });
}

/**
 * 站内提醒收进头像角标：点开才列明细。
 * 提醒接口会把未读置为已读，因此列表只在用户主动点开时才请求，之后角标清零。
 */
async function openReminders() {
  let list = [];
  try { list = (await api.get('/api/dashboard/reminders')).reminders || []; }
  catch (e) { toastErr(e.message || '提醒读取失败'); return; }
  store.reminderUnread = 0;
  paintReminderDot();
  const m = modal({
    title: '站内提醒',
    body: list.length
      ? h('div', { class: 'grid' }, ...list.slice(0, 20).map(x => h('div', { class: 'note' },
          h('div', {}, x.content),
          h('div', { class: 'sub' }, `${fmtDT(x.sent_at)} · ${x.channel === 'site' ? '站内' : x.channel}`))))
      : empty('暂无站内提醒'),
    footer: h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: () => m.close() }, '知道了')),
  });
}

/** 各角色的可访问路由与默认首页。console 不在侧栏里，但从待评列表进入，属专家合法路由；
 *  groups / assign 是合并前的旧 key，作为「分组与评委」的别名同样放行。
 *  部门管理员的超管专属页放入白名单，是为了让深链进入对应视图并显示明确的“无权限”，
 *  而不是悄悄跳回看板；这些视图会在任何业务请求之前自行拦截。
 *  首页字符串只有一份出口（route.js 的 homeHash）：路由归一化与换号清洗走同一条口径 */
const EXTRA_ROUTES = {
  admin: ['groups', 'assign'],
  department_admin: ['groups', 'assign', 'review-types', 'experts', 'backup', 'admins'],
  expert: ['console'],
};
function allowedFor(role) {
  const keys = (NAV[role] || []).filter(n => n.key).map(n => n.key);
  return new Set([...keys, ...(EXTRA_ROUTES[role] || [])]);
}

/**
 * 路由归一化：当前 hash 不属于本角色可访问范围时，改写为该角色首页。
 * 无论是否改写，结尾都同步 parseHash —— 否则 location.replace 之后 currentKey 仍是旧值，
 * 紧接着的 render() 会去加载上一个角色的页面（管理员首登即因此误发 /api/review/tasks 收到 403）。
 */
function normalizeRoute() {
  const role = store.user?.role;
  if (!role) return;
  const home = homeHash(role);
  let target = '';
  if (!location.hash || location.hash === '#' || location.hash === '#/') target = home;
  else {
    const key = location.hash.replace(/^#\/?/, '').split('?')[0];
    if (!allowedFor(role).has(key)) target = home;
  }
  /* 只改写地址、**不派发 hashchange**：用 location.replace 时浏览器会再发一次 hashchange，
     于是调用方紧接着的 render() 与事件监听里的 render() 各渲染一遍——同一次进入把整页接口全打两遍
     （实测直接打开首页进待评列表时 /api/review/tasks 被请求两次，面板页 7 个接口翻倍）。
     归一化只负责把地址纠到本角色的合法页，渲染由调用方（启动、登录成功、hashchange）决定。
     地址栏表现与 location.replace 一致：都替换当前历史项、不留返回记录。 */
  if (target && location.hash !== target) history.replaceState(null, '', target);
  parseHash();
}

/**
 * 换号（点了退出，或载入时发现已经是另一个账号）时必须一起清掉的界面状态。
 * 下面每一项都是"跟着上一个账号走"的，留着就会让新账号第一眼撞上误导性的报错，
 * 甚至跳过一道本该他自己做的动作：
 *  ① 工作台深链里的任务号 —— 新账号拿别人的号必然 404「评审任务不存在或不属于你」，
 *     界面停在"评审任务加载失败"上，非要他自己点别的栏目再回来才恢复（判定见 route.js）；
 *  ② 改密那一格的"本次已经处理过"标记（硬闸弹层与软提醒各一份）——不清的话，上一个专家弹过
 *     或被告知过一次之后，下一个还没改口令的专家就直接跳过，永远看不到本该给他的那道闸或那句提醒；
 *  ③ 届次选择在 loadMe 里按新账号自己的名单校正（校正结果同时写回 localStorage，
 *     不留"存储说 A、内存说 B"的两套）。
 */
/** 换号时必须一起清掉的会话级标记：顶号与退出走同一条口径，免得新管理员跳过待办弹层 */
function clearAccountScopedSession() {
  try { sessionStorage.removeItem('grs.adminTasksShown'); } catch { /* 隐私模式下忽略 */ }
}

function applyAccountSwitch() {
  const next = dropAccountScopedHash(location.hash, store.user?.role || 'expert');
  if (next) location.replace(next);
  forcePwdShown = false;
  pwdReminded = false;
  clearAccountScopedSession();
}

/**
 * 退出登录。只把 store.user 摘掉是不够的（见上面那段）。
 * 退出接口打不通也照样摘本地身份——留着"还是登录态"的假象更麻烦：界面停在一个
 * 已经没有会话的页面上，专家每点一下都撞一句"请先登录"，却不知道要重新登录。
 */
async function doLogout() {
  /* H-20：退出会卸载当前页面，和工作台/汇总表的离开守卫走同一条口径——
     先结算未保存的草稿与便签；守卫拦住（保存失败）就留在原页，不能把刚改的分直接丢掉。 */
  if (!(await allowLeave())) return;
  try { await api.post('/api/auth/logout'); } catch { /* 服务端没退成也要摘掉本地身份 */ }
  /* 把预览材料的本地缓存一并清掉：公用电脑上不能让下一位登录的人看到上一位专家缓存过的材料。
     缓存模块是懒加载的独立文档共用的（IndexedDB），这里失败也不影响退出本身。 */
  try { (await import('./material-cache.js')).cacheClear(); } catch { /* 清不掉就按查看人键隔离，不至于串号 */ }
  store.user = null;
  store.pending = 0;
  store.reminderUnread = 0;
  store.adminTasks = [];
  clearAccountScopedSession();
  applyAccountSwitch();
  render();
}

/* ---------------- 登录 ---------------- */
function loginView(msg) {
  const u = h('input', { id: 'login-name', name: 'login_name', type: 'text', placeholder: '登录账号', autocomplete: 'username', required: true });
  const p = h('input', { id: 'login-password', name: 'password', type: 'password', placeholder: '密码', autocomplete: 'current-password', required: true });
  const err = h('div', { class: 'err-text', role: 'alert', 'aria-live': 'polite' });
  const btn = h('button', { class: 'btn primary lg block', type: 'submit' }, '登 录');

  /* 图形验证码：挡的是"意外的高并发登录请求"（脚本误跑、页面卡住时反复提交），而且是**渐进式**的——
     同一个账号累计失败到服务端设定的次数（默认 2 次）之后才出现这一行，正常登录的人看不到它。
     要不要填一律以服务端回的 required 为准，界面自己不数次数（两边各数一份迟早分叉）。
     取票请求本身失败时按"要填"处理并保持这一行可见：反过来放行会让人点登录后被服务端
     一句"请输入图中验证码"反复拒、界面又没有框可填，那种死循环比多点一次图片重试糟糕得多。 */
  const capIn = h('input', { id: 'login-captcha', name: 'captcha_answer', type: 'text', placeholder: '图中验证码', autocomplete: 'off', maxlength: '8' });
  const capImg = h('img', { id: 'captcha-image', class: 'cap-img', alt: '验证码，点击或按回车换一张', title: '点击或按回车换一张', tabindex: '0', role: 'button' });
  const capHint = h('div', { class: 'sub' }, '');
  const capRow = h('div', { class: 'field' }, h('label', { for: 'login-captcha' }, '验证码'),
    h('div', { class: 'cap-row' }, capIn, capImg), capHint);
  let capToken = '', capEnabled = true, capRequired = false, capForName = '', capSeq = 0;
  const showCap = on => { capRow.style.display = on ? '' : 'none'; };
  const loadCap = async () => {
    const name = u.value.trim();
    const seq = ++capSeq;
    capForName = name;
    try {
      const d = await api.get('/api/auth/captcha' + (name ? `?login_name=${encodeURIComponent(name)}` : ''));
      /* 票据按账号名签发：取票期间又改了名字，或已有更晚的请求回来，旧响应一律不写 */
      if (seq !== capSeq || u.value.trim() !== name) return;
      capEnabled = !!d.enabled;
      capRequired = !!d.required;
      showCap(capRequired);
      if (!capRequired) { capToken = ''; capIn.value = ''; capHint.textContent = ''; return; }
      capToken = d.token || '';
      capImg.classList.remove('failed');
      capImg.src = d.image || '';
      capIn.value = '';
      capHint.textContent = `连续输错密码 ${(d.after_fails ?? 2)} 次后需填写图中验证码，填对即可继续登录`;
    } catch {
      if (seq !== capSeq || u.value.trim() !== name) return;
      capRequired = capEnabled; showCap(capRequired); capToken = '';
      capImg.removeAttribute('src'); capImg.classList.add('failed');
      err.textContent = '验证码加载失败，请点击图片重试';
    }
  };
  capImg.addEventListener('click', loadCap);
  capImg.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); loadCap(); } });
  /* 账号名一改，手里这张码就作废了——票据是按账号名签发的（见 lib/captcha.mjs 的 bindCaptchaName），
     不重新取一张，用户会拿旧码撞一句看不懂的"验证码不正确"。
     只在"当前已经要求填码"且名字真的变了才重取，输入停顿 400ms 再打接口，
     免得每敲一个字符发一次请求。 */
  u.addEventListener('input', debounce(() => {
    if (capRequired && u.value.trim() !== capForName) loadCap();
  }, 400));

  const submit = async () => {
    if (!u.value.trim() || !p.value) { err.textContent = '请输入账号与密码'; return; }
    if (capRequired && !capIn.value.trim()) { err.textContent = '请输入图中验证码'; capIn.focus(); return; }
    btn.disabled = true; err.textContent = '';
    try {
      await api.post('/api/auth/login', {
        login_name: u.value.trim(), password: p.value,
        captcha_token: capToken, captcha_answer: capIn.value.trim(),
      });
      await loadMe(); normalizeRoute(); render(); showAdminTasks();
    } catch (e) {
      err.textContent = e.message || '登录失败';
      p.select();
      /* 失败后重新问一次服务端：这个账号是不是已经错到"该填验证码"的次数了。
         要填就当场把框摆出来并配一张新图——留着旧图会让人以为再点一次登录就行，
         实际每次都被同一张过期/用过的码挡住。 */
      await loadCap();
      if (capRequired) capIn.focus();
    } finally { btn.disabled = false; }
  };
  const form = h('form', { class: 'login-form', onsubmit: e => { e.preventDefault(); submit(); } },
    h('div', { class: 'field' }, h('label', { for: 'login-name' }, '登录账号'), u),
    h('div', { class: 'field' }, h('label', { for: 'login-password' }, '密码'), p),
    capRow,
    err,
    h('div', { class: 'mt4' }, btn),
    h('div', { class: 'login-foot' }, '系统仅限授权评审使用 · 所有关键操作全程留痕'));
  if (msg) err.textContent = msg;
  loadCap();
  return h('div', { class: 'login-wrap' },
    h('div', { class: 'login-hero' },
      /* 480×129 是从原图（1737×466 / 172KB）重出的：登录页按 50px 显示高度画出来约 186×50，
         这份图相当于 2.6 倍像素（2 倍屏清晰），26KB；直接挂原图等于白下 6 倍字节 */
      h('img', { class: 'login-brand', src: '/img/demo-university-white-480.png', width: 480, height: 129, decoding: 'async', alt: '某某大学' }),
      h('h1', {}, '通用评审系统'),
      h('div', { class: 'lead' }, '支持成果奖、教改项目、教学案例等多种评审类型')),
    h('div', { class: 'login-card-wrap' },
      h('div', { class: 'login-card' },
        h('h2', {}, '账号登录'),
        form)));
}

async function loadMe() {
  /**
   * 身份与域字典并行取，字典在 loadMe 里取而不是每个视图各取一次：
   * 登录成功走的是 loadMe()→render()（不刷新页面），把 loadDomain 挂在这里，
   * 登录后进入的第一个页面读到的就已经是服务端下发的标签，不会先闪一帧兜底文案。
   * 未登录时这个请求 401，domain.js 内部吞掉并继续用本地兜底，登录页照常可用。
   */
  const dict = loadDomain();
  const prevId = store.user?.id || '';
  try {
    const d = await api.get('/api/auth/me');
    store.user = d.user;
    store.managed_batch_ids = Array.isArray(d.managed_batch_ids) ? d.managed_batch_ids.map(String) : [];
    const receivedBatches = d.batches || [];
    /* 部门账号以服务端管辖名单为准，空名单绝不能退化成全部届次。 */
    store.batches = store.user?.role === 'department_admin'
      ? receivedBatches.filter(b => store.managed_batch_ids.includes(String(b.id)))
      : receivedBatches;
    store.pending = d.pending_count || 0;
    store.reminderUnread = d.reminder_unread || 0;
    store.adminTasks = d.admin_tasks || [];
    store.autoAdvanced = d.auto_advanced || [];
    store.enforcePwdChange = !!d.enforce_pwd_change;
    /* 没点退出而身份就换了（会话被另一端顶掉后重新登录、另一个标签页先退了、管理员直接把
       这个浏览器让给下一位专家）：这一条兜住那类入口，判定口径与点退出时同一个函数 */
    if (prevId && d.user?.id && d.user.id !== prevId) applyAccountSwitch();
    if (!store.batchId || !store.batches.some(b => b.id === store.batchId)) {
      store.batchId = store.batches[0]?.id || '';
      /* 校正过的届次写回存储：内存与 localStorage 各留一份的话，下次整页刷新又要重校正一遍，
         而"存储里还是上一个账号选的届次"这件事在界面上完全看不出来 */
      localStorage.setItem('grs.batch', store.batchId);
    }
  } catch (e) {
    if (e.status === 401) store.user = null;
    else toastErr(e.message || '无法连接服务器');
  }
  await dict;
}

/** 新密码本地校验：规则与提示均来自服务端下发的口令策略（见 js/pwd.js） */
function checkPwd(oldP, np, np2) {
  if (!oldP) return '请输入原密码';
  return validateNewPassword(np, { oldPassword: oldP, twice: np2 });
}

/** 改密弹层（首登强制改密与顶栏自助改密共用一份实现） */
function openPwdDialog({ force = false } = {}) {
  return formModal({
    title: force ? '首次登录，请修改密码' : '修改密码',
    size: '',
    closable: !force,
    intro: '为保障评审数据安全，请将密码改为本人独有的密码。',
    fields: [
      { name: 'old_password', label: '原密码', type: 'password', required: true },
      { name: 'new_password', label: '新密码', type: 'password', required: true, hint: pwdHintText() },
      { name: 'new2', label: '确认新密码', type: 'password', required: true },
    ],
    submitText: force ? '保存并继续' : '确认修改',
    onSubmit: async v => {
      const oldP = String(v.old_password || ''), np = String(v.new_password || ''), np2 = String(v.new2 || '');
      const msg = checkPwd(oldP, np, np2);
      if (msg) throw new Error(msg);
      await api.post('/api/auth/password', { old_password: oldP, new_password: np });
      if (force) store.user.must_change_pwd = false;
      toastOk('密码已修改');
    },
  });
}

/* 首登改密这件事有两档，**开不开由服务端一处判定**（`/me` 随身份下发 `enforce_pwd_change`，
   界面不自己猜、也不数"第几次登录"）：
   · on  —— 不可关闭的弹层，改完才能继续（服务端同时把未改密账号的业务接口一律 403）；
   · off（默认，需求方 2026-10-20 定：评审现场以方便为先）—— 直接进去打分，只在每个会话里提醒一次
     "当前仍是初始密码"。管理端名单上「未换初始口令 / 口令已过期」两种标签照常留着，谁没改过口令一眼还是看得见。
   两个标记都按账号状态复位：改密成功后 `must_change_pwd` 变假，下次再置真（比如口令到期）会重新生效。
   另外硬闸那条弹层必须登记成 pinned 才不会被 `render()` 开头"关遗留弹层"顺手关掉（见 ui.js）。 */
let forcePwdShown = false;
let pwdReminded = false;
function forcePwd() {
  if (!store.user?.must_change_pwd) { forcePwdShown = false; pwdReminded = false; return; }
  if (!store.enforcePwdChange) {
    if (pwdReminded) return;
    pwdReminded = true;
    toast('当前仍是管理员发的初始密码，建议点右上角「修改密码」换成自己的；不改也可以继续评审。', 'warn', 6000);
    return;
  }
  if (forcePwdShown) return;
  forcePwdShown = true;
  openPwdDialog({ force: true });
}

/**
 * 管理端登录待办：只在每个会话弹一次。
 * 内容由服务端按届次事实算好（缺模板/缺截止/未分组/未配评委/未派发/可汇总/可归档），
 * 前端不自己推断阶段，也不把"到点会自动变"的事当成待办。
 */
function showAdminTasks() {
  if (!isManagement(store.user)) return;
  if (store.autoAdvanced?.length) {
    toast(`系统已按当前进度自动推进 ${store.autoAdvanced.length} 个届次阶段`, 'ok', 5200);
    store.autoAdvanced = [];
  }
  if (!store.adminTasks?.length) return;
  if (store.enforcePwdChange && store.user?.must_change_pwd) return;   // 先让改密弹层走完
  try { if (sessionStorage.getItem('grs.adminTasksShown') === '1') return; sessionStorage.setItem('grs.adminTasksShown', '1'); } catch { /* 隐私模式：本页仍提示 */ }
  const items = store.adminTasks;
  const goFor = x => {
    m.close();
    /* 汇总类待办的实际入口在「评分汇总」，别一律甩到届次页让管理员再找 */
    ctx.go(['all_submitted', 'need_snapshot'].includes(x.code) ? 'summary' : 'batches');
  };
  const m = modal({
    title: `待维护事项（${items.length}）`,
    size: 'wide',
    body: h('div', {}, h('p', { class: 'sub' }, '系统已按当前进度自动推进；下面这些事无法自动判定，需要你处理：'),
      ...items.map(x => h('div', { class: 'mat', style: { display: 'block', padding: '10px 12px' } },
        h('div', { class: 'row between' },
          h('div', {}, h('b', {}, `${x.batch_year || ''} ${x.batch_name || ''}`.trim()),
            h('div', { class: 'sub' }, x.label || ''),
            x.detail ? h('div', { class: 'sub' }, x.detail) : null),
          h('button', { class: 'btn sm', onclick: () => goFor(x) }, '去处理'))))),
    footer: h('div', { class: 'row end' },
      h('button', { class: 'btn', onclick: () => m.close() }, '稍后处理')),
  });
}

/* ---------------- 主框架 ---------------- */
let currentKey = '', currentParams = {};
/* 渲染代次：慢请求回来时若路由已经换过，就丢弃这次结果，避免旧页面写回新页面 */
let renderGen = 0;

async function renderView(host) {
  const gen = ++renderGen;
  clear(host);
  host.append(h('div', { class: 'grid' }, h('div', { class: 'skel' }), h('div', { class: 'skel', style: { width: '70%' } })));
  try {
    const loader = VIEWS[currentKey];
    if (!loader) throw new Error(`未知页面：${currentKey}`);
    const mod = await loader();
    if (gen !== renderGen) return;                 // 前端已切到别的路由：这次导入不再落地
    clear(host);
    const node = await mod.render(ctx, currentParams);
    if (gen !== renderGen) return;                 // render 内部若又触发导航，同样丢弃旧结果
    clear(host);
    host.append(node);
    const navItems = NAV[store.user.role] || [];
    $('.page-title') && ($('.page-title').textContent = mod.title || navItems.find(n => n.key === currentKey)?.label || '通用评审系统');
  } catch (e) {
    if (gen !== renderGen) return;                 // 过期请求的失败不覆盖新页面
    clear(host);
    host.append(h('div', { class: 'card' }, h('div', { class: 'card-bd' },
      h('h3', {}, '页面加载失败'), h('p', { class: 'err-text' }, e.message),
      h('button', { class: 'btn', onclick: () => render() }, '重试'))));
    console.error(e);
  }
}

function shell() {
  const role = store.user.role;
  const nav = NAV[role] || [];
  const batch = store.batches.find(b => b.id === store.batchId);
  const host = $('#app');
  clear(host);
  const viewHost = h('div', { class: 'content', id: 'view' });
  const makeBatchControl = () => !isManagement(store.user)
    ? (batch ? h('span', { class: 'tag blue' }, batch.name) : null)
    : store.batches.length
      ? h('label', { class: 'batch-switcher' },
        h('span', { class: 'batch-switcher-icon' }, icon('calendar', 18)),
        h('span', { class: 'batch-switcher-text' }, h('span', { class: 'batch-switcher-label' }, '当前届次'),
          h('select', { 'aria-label': '切换当前届次', onchange: async e => {
            const want = e.target.value;
            if (!(await ctx.setBatch(want))) e.target.value = store.batchId;
          } }, ...store.batches.map(b => h('option', { value: b.id, selected: b.id === store.batchId }, `${b.year} · ${b.name}`)))))
      : role === 'department_admin' ? h('span', { class: 'sub' }, '暂无管辖届次，请联系超级管理员分配') : h('span', { class: 'sub' }, '暂无届次');

  const mini = !!store.sidebarMini;
  /* 目标状态一律在点击时从 store 现取：闭包里捕获的 mini 是本次渲染时的快照，
     若写 !mini 就会永远朝同一个方向切换，表现为"点一次有效、再点没反应" */
  const navToggle = h('button', {
    class: 'nav-toggle', type: 'button', title: mini ? '展开导航栏' : '收起导航栏',
    'aria-label': mini ? '展开导航栏' : '收起导航栏', 'aria-expanded': mini ? 'false' : 'true',
    onClick: () => setSidebarMini(!store.sidebarMini),
  }, h('span', { class: 'chev', 'aria-hidden': 'true' }, mini ? '»' : '«'),
     h('span', { class: 'fold-label' }, mini ? '' : '收起导航栏'));

  const makeBell = () => h('button', { class: 'avatar avatar--bell', title: '站内提醒', 'aria-label': `站内提醒${store.reminderUnread ? `（${store.reminderUnread} 条未读）` : ''}`,
    onClick: openReminders }, esc((store.user.name || '?').slice(0, 1)),
    h('span', { class: 'bell-dot', 'data-reminder-dot': '', hidden: store.reminderUnread > 0 ? false : true }, String(store.reminderUnread)));
  const makeIdentity = () => h('div', { class: 'who' }, h('div', { style: { fontWeight: '700' } }, store.user.name),
    h('div', { class: 'sub' }, isSuperAdmin(store.user) ? roleLabel(role)
      : isManagement(store.user) ? `${roleLabel(role)} · ${store.user.department_name || '未填写部门'}`
        : `评审专家 · ${store.user.org_name || ''}`));
  const makeAccountActions = () => h('div', { class: 'row' },
    h('button', { class: 'btn sm', onClick: () => openPwdDialog() }, '修改密码'),
    h('button', { class: 'btn sm', onClick: doLogout }, '退出'));

  const root = h('div', { class: 'shell' },
    h('aside', { class: `sidebar ${mini ? 'sidebar--mini' : ''}` },
      h('div', { class: 'sidebar-brand' },
        /* 96×96 是 32px 显示尺寸 ×3（原图 467×466 / 85KB 同样只画 32px） */
        h('img', { class: 'brand-mark', src: '/img/demo-university-mark-white-96.png', width: 96, height: 96, decoding: 'async', alt: '某某大学', title: '某某大学' }),
        h('div', { class: 'brand-text' }, h('b', {}, '通用', '评审系统'), h('span', {}, isManagement(store.user) ? '管理后台' : '专家评审端'))),
      h('div', { class: 'sidebar-fold' }, navToggle),
      h('nav', { class: 'nav', 'aria-label': '主导航' }, ...nav.map(n => n.group
        ? h('div', { class: 'nav-group' }, n.group)
        : h('a', { class: `nav-item ${currentKey === n.key ? 'active' : ''}`, href: `#/${n.key}`, title: n.label,
          'aria-label': n.label, 'aria-current': currentKey === n.key ? 'page' : null,
          onClick: e => { e.preventDefault(); ctx.go(n.key); } },
          h('span', { class: 'ico' }, icon(n.icon)), h('span', { class: 'nav-label' }, n.label),
          n.key === 'mytasks' ? h('span', { class: 'dot', id: 'pending-dot', hidden: store.pending > 0 ? false : true }, String(store.pending)) : null)))),
    h('div', { class: 'main' },
      h('header', { class: 'header' },
        h('div', { class: 'page-title' }, nav.find(n => n.key === currentKey)?.label || '通用评审系统'),
        h('div', { class: 'spacer' }),
        h('div', { class: 'hdr-desktop' },
          makeBatchControl(),
          h('div', { class: 'hdr-sep', 'aria-hidden': 'true' }),
          h('div', { class: 'userchip' }, makeBell(), makeIdentity()), makeAccountActions()),
        h('div', { class: 'hdr-mobile' },
          makeBell(),
          h('details', { class: 'hdr-menu' },
            h('summary', { 'aria-label': '打开顶栏操作菜单' }, '菜单'),
            h('div', { class: 'hdr-menu-pop' },
              makeIdentity(), makeBatchControl(), makeAccountActions())))),
      viewHost));
  host.append(root);
  renderView(viewHost);
}

/**
 * 侧栏展开/收起。只改类名与按钮文案，不整页重渲染——
 * 专家可能正在表格里填分，重渲染会打断输入并丢掉未保存的内容。
 */
function setSidebarMini(v) {
  store.sidebarMini = !!v;
  localStorage.setItem('grs.sidebar', v ? 'mini' : 'full');
  const side = document.querySelector('.sidebar');
  if (!side) { render(); return; }
  side.classList.toggle('sidebar--mini', !!v);
  const btn = side.querySelector('.nav-toggle');
  if (btn) {
    const label = v ? '展开导航栏' : '收起导航栏';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-expanded', v ? 'false' : 'true');
    const chev = btn.querySelector('.chev');
    if (chev) chev.textContent = v ? '»' : '«';
    const lab = btn.querySelector('.fold-label');
    if (lab) lab.textContent = v ? '' : '收起导航栏';
  }
}

export function render() {
  const host = $('#app');
  host.hidden = false;
  $('#boot').hidden = true;
  if (!store.user) {
    /* 退出与未登录：连硬闸弹层一起关，并把"这一轮已经弹过"复位。
       少了这两行，强制改密弹层会盖在登录页上，换个账号也看不见也点不到。 */
    closeAllModals({ force: true });
    forcePwdShown = false;
    clear(host).append(loginView());
    return;
  }
  /* 路由切换或整页刷新时，关掉上一个页面遗留的弹层：否则切到别的页面还能看到旧弹层（幽灵窗口）。
     首登强制改密是 closable:false 的硬闸，closeAllModals 默认跳过——登录成功那一路会连着
     render() 两次，上一版第二次进来时把刚弹出的改密框自己关了，强制改密就此静默失效。 */
  closeAllModals();
  forcePwd();
  shell();
}

/** 当前 hash → 视图 key 与参数。解析只留 route.js 一份：换号清洗与路由归一化必须同一口径 */
function parseHash() {
  const { key, params } = splitHash(location.hash);
  currentKey = key || homeHash(store.user?.role || 'expert').slice(2);
  currentParams = params;
}

/* 路由切换前过一遍"离开守卫"：汇总表打分等有未保存输入的视图会注册守卫，
   用户确认丢弃才放行；取消则把地址改回原页且**不重渲染**（重渲染会把内存里的分数清掉）。
   回改用 history.replaceState：不新增历史条目、不触发 hashchange，因此不需要"吃掉自己事件"的标志；
   守卫挂起期间忽略新的 hashchange（leavePending），避免连点叠出第二个确认框。 */
let lastHash = location.hash;
let leavePending = false;
window.addEventListener('hashchange', async () => {
  /* 守卫挂起期间（确认框或保存请求未返回）忽略新的 hashchange：否则连点菜单会叠出第二个
     确认框，两个 handler 互相回改地址，还可能把下一次正常导航吃掉。 */
  if (leavePending) return;
  leavePending = true;
  try {
    if (!(await allowLeave())) {
      /* replaceState 不新增历史条目、也不触发 hashchange：既不会出现"后退又进被拦页"的循环，
         也不需要再维护"吃掉自己触发的一次事件"的标志。 */
      history.replaceState(null, '', lastHash || '#/');
      return;
    }
    lastHash = location.hash;
    normalizeRoute(); parseHash(); render();
  } finally { leavePending = false; }
});

/* 会话失效统一收口（M-11）：只清本地身份、回登录页，不去跑保存守卫——
   会话已经 401，草稿/便签此时也存不进去，拦着人只会让他卡在报错循环里。 */
window.addEventListener('grs:unauthorized', () => {
  if (!store.user) return;
  toast('登录状态已失效，请重新登录', 'warn', 4200);
  store.user = null;
  store.pending = 0;
  store.reminderUnread = 0;
  store.adminTasks = [];
  clearAccountScopedSession();
  applyAccountSwitch();
  render();
});

/* 兜底：任何未捕获异常都以提示条形式显式告知，避免页面静默假死（表现为"闪退"却无痕迹） */
window.addEventListener('error', e => toastErr(`页面出错：${e.message || '未知异常'}`));
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  toastErr(`操作未完成：${(r && r.message) || String(r || '未知异常')}`);
});

await loadMe();
loadPwdPolicy();                      /* 口令策略取回后即覆盖本地兜底值，不阻塞首屏 */
normalizeRoute();
parseHash();
render();
showAdminTasks();
window.__ctx = ctx;
startVersionWatch();                  /* 后台问版本，发现发新版了只在页面下方提示，不自动刷新 */
