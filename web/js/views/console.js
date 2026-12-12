import { api, rid } from '../api.js';
import { h, card, table, tag, pill, note, modal, toast, toastOk, toastErr, fmtDT, fmtN, clear, formModal, confirmBox, TASK_CLS, CHANGE_CLS } from '../ui.js';
import { TASK_LABEL, CHANGE_LABEL, taskIsSubmitted, baseInfoFields, categoryLabel } from '../domain.js';
import { setLeaveGuard, clearLeaveGuard } from '../route.js';
import { renderSchemaForm } from '../review-schema.js';

export const title = '评审工作台';

const ORIGIN_LABEL = { initial: '首次提交', revise: '撤回后修改重提', recheck: '材料更新后重评提交' };

function parseDT(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
}
function remain(end) {
  const d = parseDT(end);
  if (!d) return { text: '未设置截止时间', expired: false, soon: false };
  const ms = d.getTime() - Date.now();
  if (ms <= 0) return { text: '已逾期', expired: true, soon: true };
  const day = Math.floor(ms / 86400000), hr = Math.floor((ms % 86400000) / 3600000), min = Math.floor((ms % 3600000) / 60000);
  return { text: `剩余 ${day} 天 ${hr} 时 ${min} 分`, expired: false, soon: day < 2 };
}
const hhmmss = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * 自动暂存定时器放在模块级：切换评审对象（重新进入 render）或提交成功时一定能取消掉，
 * 否则上一条任务遗留的 2 秒草稿请求会打到已提交的任务上，被后端拒绝并弹出误导性的报错。
 */
let autoSaveTimer = null;
const cancelAutoSave = () => { if (autoSaveTimer) clearTimeout(autoSaveTimer); autoSaveTimer = null; };
/** 便签走独立入口、独立节流：分数草稿每 2 秒自动暂存，不该带着便签多打一次接口 */
let noteTimer = null;
const cancelNoteSave = () => { if (noteTimer) clearTimeout(noteTimer); noteTimer = null; };

/** 未评完的状态与先后（需重评最急）。待评列表、提交后自动接续、404 自救三处共用一份，
 *  各数一份迟早跳出不同顺序 */
const OPEN_ORDER = { needs_recheck: 0, pending: 1, in_progress: 2 };

export async function render(ctx, params) {
  cancelAutoSave();
  cancelNoteSave();
  const wrap = h('div');
  const taskId = String(params.task || params.task_id || '');
  /* 这张工作台是为"进来时那个账号"打开的：自动暂存与便签都是延后触发的定时器，
     它们不认识账号。换了号还让它把上一个账号的任务号打到新会话上，服务端按隔离口径
     回一句 404，界面上就冒出一句专家自己都没做过的报错，所以每次触发先确认人没换。 */
  const owner = ctx.store.user?.id || '';
  const sameAccount = () => !!ctx.store.user && ctx.store.user.id === owner;
  if (!taskId) {
    wrap.append(note('未指定评审任务', 'warn'),
      h('button', { class: 'btn primary', onclick: () => ctx.go('mytasks') }, '返回待评列表'));
    return wrap;
  }

  const S = {
    d: null, total: null, opinion: '', grade: '', note: '', noteDirty: false,
    items: {}, result: {}, recommendation: '',
    activeMat: '', activeVer: '', activeVerCur: '',
    compareOn: false, compareSel: [],
    versions: null, tokens: new Map(),
    autoSaved: '', dirty: false, recovered: false,
    splitHost: null, leftPane: null, scorePane: null, leftBody: null,
    scoreInput: null, totalDisplay: null, bandLegend: null,
    autoGrade: null, autoGradeHint: null, autoTip: null, compareVerMap: {},
    noteTip: null, noteInput: null,
    /* 内容版本：保存请求在途时用户继续编辑，旧响应不能把新的 dirty 清掉（H-19）。
       分数/意见与便签各一条，互不覆盖。 */
    rev: 0, noteRev: 0,
  };
  let tickTimer = null;
  /* 提交在途闸 + 本次动作的请求号：
     · 闸必须在第一个 await 之前立起来，否则"等草稿/便签保存"的那几帧里第二次点击还能进来；
     · 请求号在处理成功前一直复用，网络结果未知后用户再点，服务端按同号同体回放，不会多出一版。 */
  let submitting = false;
  let submitRid = '';
  let submitBodyKey = '';
  /* 每次重载都推进视图代次；提交后的异步接续只允许仍属于这一代、且节点仍挂载时跳转。 */
  let viewGen = 0;
  /* 草稿/便签的串行链必须在第一个 await 之前初始化：render 在 await load() 之后就 return，
     下面的函数声明虽会提升，但 let 在 return 之后永远不执行——saveDraft 一调用就撞
     "Cannot access 'draftChain' before initialization"。 */
  let draftChain = Promise.resolve();
  let noteChain = Promise.resolve();
  /* 每个预览挂载点各自记一个序号：切版本时旧票据回来得晚，也不能把新版本 iframe 冲掉。
     必须声明在 await load() **之前**：load 里同步调用 mountPreview（函数声明已提升），
     声明留在下面的话首次进页就撞 TDZ（"Cannot access 'previewSeq' before initialization"）。 */
  const previewSeq = new WeakMap();
  /* objectLabel 被 paint → headerCard 在**首次 load() 期间**调用，必须声明在 await load() 之前：
     const 不会提升，声明留在下面的话首次进页就撞 TDZ（"Cannot access 'objectLabel' before initialization"），
     与上面 previewSeq 同一条纪律。 */
  const objectLabel = () => S.d?.schema?.labels?.object || S.d?.schema?.meta?.object_label || '评审对象';

  wrap.append(h('div', { class: 'skel' }));
  await load();

  /* 离开守卫：切页/换届/后退前把未结算的草稿与便签存完；存失败就不放行，避免"刚改的分被卸载"。
     与汇总表的确认式守卫不同：这里能自动保存，所以先存再说，只有真失败才拦。 */
  const onBeforeUnload = e => {
    if (wrap.isConnected && (S.dirty || S.noteDirty)) { e.preventDefault(); e.returnValue = ''; }
  };
  const leaveGuard = async () => {
    /* 放行时顺手摘掉 beforeunload：本页每次 render 都会重新注册，
       只注册不摘会在切 N 次任务后累积 N 个监听器（旧闭包因 wrap 已断连无副作用，但仍是纯泄漏）。 */
    const allow = () => { window.removeEventListener('beforeunload', onBeforeUnload); return true; };
    if (!wrap.isConnected) { clearLeaveGuard(leaveGuard); return allow(); }
    if (!S.dirty && !S.noteDirty) return allow();
    if (expired()) return (await confirmDiscardUnsaved()) && allow();
    const [a, b] = [await saveDraft(false), await saveNote(false)];
    /* 保存途中恰好跨过截止：接口已不可写，给用户明确的放弃出口，不能永久卡在守卫里。 */
    if (expired() && (S.dirty || S.noteDirty)) return (await confirmDiscardUnsaved()) && allow();
    if (a === false || b === false) return false;   // saveDraft/saveNote 已经各自提示过，不重复弹
    return allow();
  };
  async function confirmDiscardUnsaved() {
    const go = await confirmBox({
      title: '评审已截止，未保存内容无法再暂存', okText: '放弃未保存草稿并离开', danger: true,
      message: '当前评审已过截止时间，剩余草稿或便签不能再保存到服务器。',
      detail: '取消可留在本页查看；确认放弃后离开或切换评审对象，未保存内容将丢失。',
    });
    if (go) {
      S.dirty = false; S.noteDirty = false;
      cancelAutoSave(); cancelNoteSave();
    }
    return go;
  }
  setLeaveGuard(leaveGuard);
  window.addEventListener('beforeunload', onBeforeUnload);
  return wrap;

  /* ---------------- 载入与状态派生（全部为 function 声明，可提升，paint 链路安全） ---------------- */
  async function load() {
    const gen = ++viewGen;
    try { S.d = await api.get(`/api/review/task/${taskId}`); }
    catch (e) {
      if (gen !== viewGen) return;
      /* 404 在这一句上有两种完全不同的含义，混在一起报就成了死胡同：
         ① 这个任务号不属于当前账号——同一浏览器换了号留下的深链、别人转来的链接、届次已删；
         ② 任务确实是他自己的，但评分表还没生成（管理端侧的数据问题，得让他去找管理员）。
         判据只用现成的事实：这个 id 在不在他自己的任务清单里。①就接着走他自己的第一条待评，
         ②照常把中文原因报出来——把数据问题悄悄跳走，比让人撞一次报错更糟。 */
      if (e.status === 404 && !S.recovered && await redirectToOwnTask()) return;
      toastErr(e.message || '评审任务加载失败');
      clear(wrap);
      wrap.append(card('评审任务加载失败', h('div', {}, h('p', { class: 'err-text' }, e.message || '接口不可用'),
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', onclick: () => { clear(wrap).append(h('div', { class: 'skel' })); load(); } }, '重新加载'),
          h('button', { class: 'btn', onclick: () => ctx.go('mytasks') }, '返回待评列表')))));
      return;
    }
    if (gen !== viewGen) return;
    const dr = S.d.draft || {};
    const cu = S.d.current || null;
    /* 指标/定性模式的草稿常常只有 items（总分由服务端算、overall_grade 为空），
       只按 total_score/意见/档位判断会把这类草稿当成"没有草稿"，重新打开时退回当前提交，
       专家刚填的指标就看不见了（再提交还会用旧值覆盖草稿）。便签不算草稿内容：
       它提交后仍保留，算进来会让已提交任务显示成空白评分表。 */
    const draftItems = Array.isArray(dr.items) ? dr.items : (dr.items && typeof dr.items === 'object' ? Object.values(dr.items) : []);
    const hasDraft = dr && ((dr.total_score !== undefined && dr.total_score !== null)
      || !!dr.overall_opinion || !!dr.overall_grade || !!dr.recommendation
      || draftItems.length > 0 || (dr.result && Object.keys(dr.result).length > 0));
    const src = hasDraft ? dr : (cu || {});
    S.total = src.total_score === null || src.total_score === undefined || src.total_score === '' ? null : Number(src.total_score);
    S.opinion = src.overall_opinion || '';
    S.grade = src.overall_grade || (cu && cu.overall_grade) || '';
    const srcItems = Array.isArray(src.items) ? src.items : (src.items && typeof src.items === 'object' ? Object.values(src.items) : []);
    S.items = Object.fromEntries(srcItems.map(x => [x.indicator_id || x.code, x]));
    S.result = src.result && typeof src.result === 'object' ? src.result : {};
    S.recommendation = src.recommendation || (cu && cu.overall_grade) || '';
    /* 便签只存在草稿里（提交与撤回都会保留它），与分数、意见走各自的入口 */
    S.note = dr.note || '';
    const ms = S.d.materials || [];
    /* 重新载入（提交/撤回后）整体重建，避免复用旧的禁用输入与过期票据 */
    S.leftPane = null; S.scorePane = null; S.leftBody = null; S.splitHost = null;
    S.tokens = new Map(); S.versions = null;
    if (!ms.some(m => m.id === S.activeMat)) {
      S.activeMat = ms[0]?.id || ''; S.activeVer = ms[0]?.version_id || ''; S.activeVerCur = S.activeVer;
    } else {
      /* 同一渲染内再次 load 时（提交后回落、错误卡片重载），管理员可能已把材料改成新版本：
         只有专家此前停在"当时的当前版"才跟随刷新；正在翻看历史版本时不打断他的选择。 */
      const cur = ms.find(m => m.id === S.activeMat);
      if (cur && S.activeVerCur && cur.version_id && cur.version_id !== S.activeVerCur && S.activeVer === S.activeVerCur) {
        S.activeVer = cur.version_id;
      }
      if (cur) S.activeVerCur = cur.version_id || '';
    }
    S.compareSel = S.compareSel.filter(id => ms.some(m => m.id === id));
    if (S.compareOn && S.compareSel.length < 2) S.compareOn = false;
    paint();
  }

  /**
   * 拿自己的待评清单重新定位（只在上面那条 404 之后调用）。
   * 只用一个现成的事实做判据：这个任务号在不在他自己的清单里。
   * 在 → 报错另有原因（例如评分表没生成），不该替他跳转；不在 → 这就是别人的号，
   * 直接换到他自己该评的第一条（需重评 → 待评审 → 进行中，与待评列表同一份排序常量），
   * 一条都没有就回待评列表，绝不把专家堵在这一页。
   * 防循环：跳过去的新号是自己清单里的号，即便再失败，"在不在清单里"这条判据
   * 必然返回 false，于是老实报错，不会两页之间来回弹。
   */
  async function redirectToOwnTask() {
    let mine = [];
    try { mine = (await api.get('/api/review/tasks', { batch_id: ctx.store.batchId })).tasks || []; }
    catch { return false; }                     // 连自己的清单都取不到：老实报错，不跳转
    if (mine.some(t => t.task_id === taskId)) return false;
    S.recovered = true;
    /* 服务端已按 TASK_ORDER_BY 排好，这里不再二次排序（否则与"第 N / 共 M"的口径分叉） */
    const open = mine.filter(t => OPEN_ORDER[t.status] !== undefined);
    if (open.length) {
      toast(`这个任务号不属于当前账号（多半是同一浏览器换过登录），已改用你的待评任务：${String(open[0].title || '').slice(0, 20)}`, 'plain', 4200);
      ctx.go('console', { task: open[0].task_id });
    } else {
      toast('这个任务号不属于当前账号，已返回你的待评列表', 'plain', 3600);
      ctx.go('mytasks');
    }
    return true;
  }

  function responseMode() { return String((S.d && S.d.response_mode) || (S.d && S.d.template && S.d.template.tpl && S.d.template.tpl.response_mode) || 'total_only'); }
  function scoreMax() { return Number((S.d && S.d.score_scale && S.d.score_scale.max) || (S.d && S.d.template && S.d.template.tpl && S.d.template.tpl.total_score) || 100); }
  function scoreUnit() { return (S.d && S.d.score_scale && S.d.score_scale.unit) || '分'; }
  function bands() { return (S.d && (S.d.bands || (S.d.template && S.d.template.bands))) || []; }
  function refs() { return (S.d && S.d.reference_indicators) || []; }
  function mats() { return (S.d && S.d.materials) || []; }
  function matById(id) { return mats().find(m => m.id === id) || null; }
  function editable() { return !taskIsSubmitted(S.d.task.status); }
  function expired() { return !!S.d && (!!S.d.expired || remain(S.d.deadline).expired); }
  function isRO() { return !editable() || expired(); }
  function bandOfTotal(t) {
    if (t === null || t === undefined || Number.isNaN(Number(t))) return null;
    return bands().find(b => Number(t) >= Number(b.min_total) && Number(t) <= Number(b.max_total)) || null;
  }

  function paint() {
    clear(wrap);
    const d = S.d;
    wrap.append(headerCard(), stateNotes(), compareBar(), S.splitHost = buildSplit());
    if (params.pane === 'mat') setTimeout(() => S.leftPane && S.leftPane.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
    startClockTicker();
    updateScoreDisplay();
    if (S.autoTip) S.autoTip.textContent = editable() && !expired() ? '自动暂存' : '';
  }

  function startClockTicker() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    const upd = () => {
      /* 离开本页后 wrap 已从文档摘除，自己停掉，避免定时器与已卸载 DOM 一起泄漏。
         但首次 paint 发生在挂载之前（wrap 尚未入文档），这一次仍要先把倒计时写进节点；
         只有定时器已经在跑、页面又确已卸载时才停表，否则首屏倒计时会空白 30 秒。 */
      if (!wrap.isConnected && tickTimer) { clearInterval(tickTimer); tickTimer = null; return; }
      const rm = remain(S.d.deadline);
      wrap.querySelectorAll('[data-clock]').forEach(el => {
        el.textContent = rm.text;
        el.style.color = rm.expired ? 'var(--danger)' : rm.soon ? 'var(--warn)' : 'inherit';
        el.style.fontWeight = rm.soon || rm.expired ? '700' : 'normal';
      });
    };
    upd();
    tickTimer = setInterval(upd, 30000);
  }

  /* ---------------- 顶部：两条信息带，各自"左信息 + 右按钮簇"（.wb-band） ---------------- */
  function headerCard() {
    const p = S.d.project || {};
    return card(null, h('div', { class: 'col', style: { gap: '10px' } },
      h('div', { class: 'wb-band' },
        h('div', { class: 'wb-name' },
          h('h2', { style: { margin: '0' } }, p.title || ''),
          pill(TASK_LABEL[S.d.task.status] || S.d.task.status, TASK_CLS[S.d.task.status] || 'grey'),
          /* 版本号默认不露：专家只关心"当前有效分是多少"，v2/v3 是审计信息，
             要看的时候走「修订记录」（那里有完整版本轨迹）。 */
          S.d.current ? tag(`当前有效分 ${fmtN(S.d.current.total_score)}`, 'blue') : tag('尚未提交', 'plain')),
        h('div', { class: 'wb-acts' },
          h('button', { class: 'btn sm', onclick: openProject }, `${objectLabel()}信息（参考）`),
          h('button', { class: 'btn sm', onclick: () => ctx.go('grid') }, '汇总表打分'),
          h('button', { class: 'btn sm', onclick: () => ctx.go('mytasks') }, '返回列表'))),
      posBar()));
  }

  /**
   * 位置感：第 N / 共 M 项 + 上一条 / 下一条 / 跳到下一个未评。
   * 顺序由服务端按待评列表同一份口径算好（services/review.mjs 的 TASK_ORDER_BY），
   * 界面不自己数——两处各数一份迟早会跳反。
   */
  function posBar() {
    const pos = S.d.position;
    if (!pos || !pos.total) return h('div', { class: 'wb-band wb-band--pos' },
      h('div', { class: 'wb-info' }, h('span', { class: 'sub' }, '本条不在你的待评列表里（可能刚被调整），请用「返回列表」重新进入')));
    const jump = async (to, tip) => {
      if (!to) return;
      if (!(await leaveGuard())) return;
      if (!wrap.isConnected) return;
      ctx.go('console', { task: to.task_id });
      if (tip) toast(tip, 'plain', 2600);
    };
    const nav = (label, to, kind = '') => h('button', {
      class: `btn sm ${kind}`, disabled: !to, title: to ? `${to.title || ''}` : '已经到头了',
      onclick: () => jump(to),
    }, label);
    return h('div', { class: 'wb-band wb-band--pos' },
      h('div', { class: 'wb-info' },
        h('span', { class: 'pill blue' }, `第 ${pos.index} / 共 ${pos.total} 项`),
        h('span', { class: 'sub' }, pos.open_left ? `还剩 ${pos.open_left} 项没评完` : (taskIsSubmitted(S.d.task.status) ? `全 ${pos.total} 项都已提交` : '本项尚未提交'))),
      /* 上一条 / 下一条 是同一个动作的两个方向，并成一组分段控件；
         「跳到下一个未评」是另一件事（跨已完成项），留白隔开并保主色 */
      h('div', { class: 'wb-acts wb-acts--nav' },
        h('span', { class: 'btn-group' }, nav('← 上一条', pos.prev), nav('下一条 →', pos.next)),
        pos.next_open ? h('button', { class: 'btn sm primary', title: pos.next_open.title || '',
          onclick: () => jump(pos.next_open, `已跳到下一个未评完的评审对象：${String(pos.next_open.title || '').slice(0, 20)}`) }, '跳到下一个未评') : null));
  }

  function stateNotes() {
    const d = S.d, box = h('div');
    if (d.task.status === 'needs_recheck') {
      box.append(note(h('div', {}, h('b', {}, `该${objectLabel()}材料发生实质性修改，任务已置为「需重评」。`),
        h('span', {}, '请以最新版本材料重新确认总分（档位随分数自动判定）'),
        h('div', { style: { marginTop: '6px' } }, h('button', { class: 'btn sm primary', onclick: () => { const el = responseMode() === 'total_only' ? S.scoreInput : wrap.querySelector('.generic-response input, .generic-response select, .generic-response textarea'); if (el) { el.focus(); el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } } }, '前往重新确认评分'))), 'danger'));
    }
    if (d.stale) {
      /* 那句原因由服务端随票据给出（`stale_reason`）：它知道到底是"材料实质更新要重评"还是"评过的材料被移出"，
         界面自己写一句"版本提示"就把两种情况糊成同一个说法。取不到时退回旧文案，不留空。 */
      box.append(note(h('div', {}, h('b', {}, '版本提示：'), h('span', {}, d.stale_reason || '当前有效分对应旧材料版本')), 'warn'));
    }
    if (expired()) {
      box.append(note(`评审已于 ${fmtDT(d.deadline)} 截止，暂存草稿、正式提交与撤回均已关闭`, 'danger'));
    }
    if (taskIsSubmitted(d.task.status)) {
      /* 尾巴那句跟着真实窗口走：本组提前收口之后，上一条红字已经写明"撤回已关闭"，
         这里再说"截止前可撤回修改"就是自相矛盾（分组级评审时间上线后真点看到的） */
      const tail = expired() ? '评审已截止，这份评分不能再撤回修改。' : '截止前可撤回修改。';
      /* 意见是专家自己写的，末尾常带句号；再补一个句号就印成"推荐。。"（真点实测到） */
      const op = String((d.current && d.current.overall_opinion) || '（未填写）');
      const submittedText = responseMode() === 'qualitative'
        ? `推荐意见「${(d.current && d.current.overall_grade) || '—'}」`
        : `总分 ${fmtN(d.current && d.current.total_score)} ${scoreUnit()}，档位「${(d.current && d.current.overall_grade) || '—'}」`;
      box.append(note(h('div', {}, h('b', {}, `已于 ${fmtDT(d.current && d.current.submitted_at)} 提交评分。`),
        h('span', {}, `${submittedText}。总体意见：${op}${/[。！？；.]$/.test(op.trim()) ? '' : '。'}${tail}`)
        ), 'ok'));
    }
    if (!mats().length) box.append(note(`该${objectLabel()}尚未上传任何材料文件`, 'warn'));
    return box;
  }

  /* ---------------- 分栏布局 ---------------- */
  function buildSplit() {
    if (!S.leftPane) S.leftPane = leftPane();
    if (!S.scorePane) S.scorePane = scorePane();
    const host = h('div', { class: S.compareOn ? 'split work compare' : 'split work' });
    if (S.compareOn) host.append(...S.compareSel.map(id => comparePane(matById(id))).filter(Boolean), S.scorePane);
    else host.append(S.leftPane, S.scorePane);
    return host;
  }

  function repaintSplit() {
    const old = S.splitHost;
    S.splitHost = buildSplit();
    if (old && old.parentNode) old.replaceWith(S.splitHost);
    refreshCompareBar();
    updateScoreDisplay();
  }

  function compareBar() {
    const bar = h('div', { class: 'card', hidden: true });
    bar.dataset.role = 'compare-bar';
    return bar;
  }
  function refreshCompareBar() {
    const bar = wrap.querySelector('[data-role=compare-bar]');
    if (!bar) return;
    bar.hidden = !S.compareOn;
    if (!S.compareOn) return;
    clear(bar).append(h('div', { class: 'card-bd', style: { padding: '10px 14px' } },
      h('div', { class: 'row' },
        h('b', {}, '同屏对比'),
        h('span', { class: 'sub' }, `已选 ${S.compareSel.length}/2 份`),
        h('span', { style: { flex: '1' } }),
        ...mats().map(m => h('button', {
          type: 'button', class: `btn sm compare-tag ${S.compareSel.includes(m.id) ? 'primary' : ''}`,
          'aria-pressed': S.compareSel.includes(m.id) ? 'true' : 'false',
          onclick: () => toggleCompare(m.id),
        }, `${m.name} v${m.ver_no ?? '—'}`)),
        h('button', { class: 'btn sm', onclick: () => { S.compareOn = false; repaintSplit(); } }, '退出对比'))));
  }

  function toggleCompare(id) {
    if (S.compareSel.includes(id)) {
      if (S.compareSel.length <= 2 && S.compareOn) { toast('同屏对比至少需要 2 份材料', 'warn'); return; }
      S.compareSel = S.compareSel.filter(x => x !== id);
    } else {
      if (S.compareSel.length >= 2) { toast('本轮材料共 2 份，最多同屏对比 2 份', 'warn'); return; }
      S.compareSel = [...S.compareSel, id];
    }
    if (S.compareSel.length >= 2 && !S.compareOn) S.compareOn = true;
    if (S.compareOn && S.compareSel.length < 2) S.compareOn = false;
    refreshLeft();
    repaintSplit();
  }

  /* ---------------- 左：材料区（本轮恒为 2 份 PDF） ---------------- */
  /** 全屏图标：四角向内收的方框，颜色随按钮文字（currentColor），不引外部图标库 */
function fullscreenGlyph() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(path);
  return svg;
}

function leftPane() {
    const pane = h('div', { class: 'pane' });
    const cmpCb = h('input', { type: 'checkbox', checked: S.compareOn, onchange: e => {
      if (e.target.checked && S.compareSel.length < 2) {
        S.compareSel = mats().slice(0, 2).map(m => m.id);
        if (S.compareSel.length < 2) { toast('本轮材料不足 2 份，无法同屏对比', 'warn'); e.target.checked = false; return; }
      }
      S.compareOn = e.target.checked;
      repaintSplit();
    } });
    const openBtn = h('button', { class: 'btn sm', onclick: openInNewTab }, fullscreenGlyph(), '全屏查看');
    pane.append(h('div', { class: 'pane-hd' },
      h('b', {}, '评审材料'),
      h('span', { class: 'sub' }, `${mats().length} 份`),
      h('span', { style: { flex: '1' } }),
      openBtn,
      h('label', { class: 'check' }, cmpCb, '同屏对比'),
      h('button', { class: 'btn sm ghost', onclick: openProject }, '评审对象信息（参考）')));
    const body = h('div', { class: 'pane-bd' });
    pane.append(body);
    pane.dataset.role = 'left-pane';
    S.leftBody = body;
    refreshLeft();
    return pane;
  }

  function refreshLeft() {
    if (!S.leftBody) return;
    clear(S.leftBody);
    const listBox = h('div', {
      class: 'mat-list',
      style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px', maxHeight: 'none', overflow: 'visible' },
    });
    mats().forEach(m => {
      const row = h('div', { class: `mat ${S.activeMat === m.id ? 'on' : ''}`, title: m.name },
        h('span', { class: 'nm' }, m.name),
        /* 材料的版本号同样默认收起：只有点「查看历史版本」或进同屏对比时才出现（那两处自带 v 号）。
           "未上传"是上传状态、不是版本，保留；布局按 flex 行自动收缩，不会留空格。 */
        m.version_id ? null : tag('未上传'),
        m.change_type ? tag(CHANGE_LABEL[m.change_type] || m.change_type, CHANGE_CLS[m.change_type]) : null,
        h('input', { type: 'checkbox', checked: S.compareSel.includes(m.id), title: '加入同屏对比（最多 2 份）', onclick: e => { e.stopPropagation(); toggleCompare(m.id); } }));
      row.addEventListener('click', () => {
        S.activeMat = m.id;
        S.activeVer = m.version_id || '';
        S.activeVerCur = S.activeVer;
        refreshLeft();
      });
      listBox.append(row);
    });
    S.leftBody.append(listBox);
    const m = matById(S.activeMat);
    if (!m) { S.leftBody.append(emptyBox(`该${objectLabel()}暂无材料`)); return; }
    if (!m.version_id) { S.leftBody.append(emptyBox('该材料尚未上传文件')); return; }

    const viewMount = h('div');
    const verSel = h('select', { title: '查看历史版本', style: { maxWidth: '240px' }, onchange: e => { S.activeVer = e.target.value; mountPreview(e.target.value, viewMount); } });
    verSel.append(h('option', { value: m.version_id, selected: true }, `v${m.ver_no} · 当前版（${CHANGE_LABEL[m.change_type] || m.change_type || '—'}）`));

    /* 历史版本：专家评审时基本用不到，收在预览下方的次要位置，点开才出现下拉，不占主流程视线。
       版本清单也**等点开再取**：这一栏每次重绘都去要一遍 /api/materials 只为填一个默认收起的选择框，
       等于每翻一份材料白搭一次往返（弱网下就是几百毫秒白等）。 */
    const verRow = h('div', { class: 'ver-row', hidden: true }, h('span', { class: 'sub' }, '切换到其他版本'), verSel);
    let verFilled = false;
    const fillVerOptions = () => {
      if (verFilled) return;
      verFilled = true;
      ensureVersions(m.id).then(vs => {
        vs.filter(v => v.ver_no !== m.ver_no).forEach(v => verSel.append(
          h('option', { value: v.id }, `v${v.ver_no} · ${CHANGE_LABEL[v.change_type] || v.change_type || '历史版'} · ${fmtDT(v.created_at)}`)));
      }).catch(() => { verFilled = false; });   /* 失败允许下次点开再试，否则这个下拉会一直空着 */
    };
    const verBtn = h('button', { class: 'btn sm ghost', onclick: () => {
      verRow.hidden = !verRow.hidden;
      verBtn.textContent = verRow.hidden ? '查看历史版本' : '收起历史版本';
      if (!verRow.hidden) fillVerOptions();
    } }, '查看历史版本');
    S.leftBody.append(viewMount);
    S.leftBody.append(h('div', { class: 'ver-foot' }, verBtn, verRow));
    mountPreview(S.activeVer || m.version_id, viewMount);
  }

  function emptyBox(text) {
    return h('div', { class: 'viewer' }, h('div', { style: { padding: '24px' } }, note(text, 'warn')));
  }

  async function ensureVersions(materialId) {
    if (!S.versions) {
      const r = await api.get('/api/materials', { project_id: S.d.task.project_id });
      S.versions = Object.fromEntries((r.materials || []).map(x => [x.id, x.versions || []]));
    }
    return S.versions[materialId] || [];
  }

  /* ---------------- 预览（票据 + 水印，禁下载） ---------------- */
  function previewUrl(tk, fallbackVid) {
    if (tk.preview_url) return tk.preview_url;          /* 后端已给出含 v/t/wm/name 的完整地址 */
    const m = /\/api\/materials\/stream\/([^?]+)\?t=([^&]+)/.exec(tk.file_url || '');
    const vid = m ? decodeURIComponent(m[1]) : fallbackVid;
    const tok = m ? decodeURIComponent(m[2]) : tk.token;
    const qs = new URLSearchParams({ v: vid, t: tok || '' });
    if (tk.watermark) qs.set('wm', tk.watermark);
    if (tk.file_name) qs.set('name', tk.file_name);
    return `/preview.html?${qs.toString()}`;
  }

  /**
   * 全屏查看只看当前材料：preview.html 是独立整页只读查看器，无下载入口。
   * 这里**只开新标签，不在原页退回同页遮罩**：有的浏览器/扩展虽然真的开了标签，window.open 仍会返回 null，
   * 一旦按"被拦截"去弹同页大弹窗，回到原窗口就会看到一层本不该出现的预览遮罩。
   * 真被拦截时给一句提示，让用户允许弹窗后重试。
   */
  async function openInNewTab() {
    const vid = S.activeVer || (matById(S.activeMat) && matById(S.activeMat).version_id);
    if (!vid) { toast('该材料尚未上传文件', 'warn'); return; }
    try {
      const tk = await get_token(vid);
      const url = previewUrl(tk, vid);
      let win = null;
      try {
        win = window.open(url, '_blank');
        if (win) { try { win.opener = null; } catch { /* 跨域时忽略 */ } }
      } catch { win = null; }
      if (!win) {
        /* 有的浏览器确实开了标签却仍返回 null：新标签抢走焦点时原页 hasFocus() 为假，
           这时不该再弹"被拦截"提示；只有焦点还在原页（真的没开出来）才提醒。 */
        setTimeout(() => {
          if (document.hasFocus()) toast('未打开新窗口：请允许本站弹出窗口后重试', 'warn', 4200);
        }, 700);
      }
    } catch (e) { toastErr(e.message || '无法打开预览'); }
  }

  async function get_token(versionId) {
    /* 票据有效期与会话同为 ≥2 小时，这里按 100 分钟复用，避免来回切材料就反复取票 */
    const hit = S.tokens.get(versionId);
    if (hit && Date.now() - hit.at < 100 * 60000) return hit.tk;
    const tk = await api.get(`/api/materials/versions/${versionId}/preview-token`);
    S.tokens.set(versionId, { tk, at: Date.now() });
    return tk;
  }

  /* 切版本时旧票据回来得晚，也不能把新版本 iframe 冲掉——序号表见上方 previewSeq（TDZ 说明） */
  async function mountPreview(versionId, mount) {
    const gen = (previewSeq.get(mount) || 0) + 1;
    previewSeq.set(mount, gen);
    const fresh = () => previewSeq.get(mount) === gen && mount.isConnected;
    if (!versionId) { if (fresh()) clear(mount).append(emptyBox('该材料尚未上传文件')); return; }
    clear(mount).append(h('div', { class: 'viewer' }, h('div', { class: 'mat-loading' },
      h('div', { class: 'spin' }),
      h('b', {}, '正在加载材料预览…'),
      h('div', { class: 'sub' }, '大文件首次打开需要一些时间，请保持本页打开'))));
    let tk;
    try { tk = await get_token(versionId); }
    catch (e) {
      if (!fresh()) return;
      toastErr(e.message || '预览加载失败');
      clear(mount).append(h('div', { class: 'viewer' }, h('div', { style: { padding: '16px' } }, note('预览加载失败：' + (e.message || '无权查看或已失效'), 'danger'))));
      return;
    }
    if (!fresh()) return;
    if (!tk.inline) {
      const tip = tk.need_pdf
        ? '该材料尚未生成 PDF 预览版'
        : `该材料为 ${String(tk.ext || '').toUpperCase()} 格式，不支持在线预览`;
      clear(mount).append(h('div', { class: 'viewer' }, h('div', { style: { padding: '20px' } },
        note(h('div', {}, h('b', {}, '暂无法在线预览'), h('div', {}, tip)), 'warn'))));
      return;
    }
    clear(mount).append(h('div', { class: 'viewer' },
      /* 水印只由 preview.html 那一层铺：工作台再叠一层会与它错位压印，看起来就是"水印重叠" */
      h('iframe', { src: previewUrl(tk, versionId), title: tk.file_name || '评审材料预览', loading: 'lazy', referrerPolicy: 'same-origin' })));
  }

  function comparePane(m) {
    if (!m) return null;
    const pane = h('div', { class: 'pane' });
    const mount = h('div');
    const verSel = h('select', { style: { maxWidth: '180px' }, onchange: e => { S.compareVerMap[m.id] = e.target.value; mountPreview(e.target.value, mount); } });
    verSel.append(h('option', { value: m.version_id || '' }, `v${m.ver_no ?? '—'} · 当前版`));
    pane.append(h('div', { class: 'pane-hd' },
      h('b', {}, m.name), tag(m.version_id ? `v${m.ver_no}` : '未上传'),
      h('span', { style: { flex: '1' } }), verSel,
      h('span', { class: 'x', title: '移出对比', style: { cursor: 'pointer' }, onclick: () => toggleCompare(m.id) }, '×')),
      h('div', { class: 'pane-bd' }, mount));
    if (m.version_id) {
      ensureVersions(m.id).then(vs => {
        vs.filter(v => v.ver_no !== m.ver_no).forEach(v => verSel.append(h('option', { value: v.id }, `v${v.ver_no} · ${fmtDT(v.created_at)}`)));
      }).catch(() => {});
      mountPreview(S.compareVerMap[m.id] || m.version_id, mount);
    } else clear(mount).append(emptyBox('该材料尚未上传文件'));
    return pane;
  }

  /* ---------------- 右：评分区（百分制整体总分） ---------------- */
  function scorePane() {
    const d = S.d, ro = isRO();
    const pane = h('div', { class: 'pane pane--score' });
    pane.append(h('div', { class: 'pane-hd' },
      h('b', {}, (d.template && d.template.tpl && d.template.tpl.name) || '评分'),
      responseMode() === 'total_only' ? tag(`满分 ${scoreMax()} ${scoreUnit()}`) : tag(responseMode() === 'indicator' ? '指标评分' : '定性评价'),
      h('span', { style: { flex: '1' } }),
      h('span', { class: 'sub' }, `截止 ${fmtDT(d.deadline)}`), h('span', { class: 'sub', dataset: { clock: '1' } })));

    const bd = h('div', { class: 'pane-bd' });

    /* 评分参考提示卡 */
    bd.append(refCard());

    /* 醒目总分输入 */
    S.totalDisplay = h('div', { class: 'v' }, '—');
    S.scoreInput = h('input', {
      type: 'number', min: 0, max: scoreMax(), step: '1', disabled: ro,
      value: S.total === null || S.total === undefined ? '' : S.total,
      class: 'big-score',
      style: {
        /* 字号与内边距由 components.css 统一给（窄栏会自动压小），这里不再写内联值 */
        fontWeight: '800', fontFamily: 'var(--mono)',
        width: '100%', textAlign: 'center',
        borderRadius: 'var(--radius)', border: '2px solid var(--brand-500)',
        color: 'var(--brand-700)', background: '#fff', outline: 'none',
      },
      oninput: e => {
        const raw = e.target.value;
        if (raw === '') S.total = null;
        else {
          const n = Number(raw);
          if (Number.isFinite(n) && n > scoreMax()) {
            e.target.value = String(scoreMax());   /* 显示值必须与入库值一致，不能框里 880、实际按 100 交 */
            toast(`总分不能超过满分 ${scoreMax()}，已按满分计`, 'warn', 2600);
          }
          S.total = Number.isFinite(n) ? clamp(n, 0, scoreMax()) : null;
        }
        /* 档位一律由总分自动判定：专家只需要填分数，档位不选、也不反过来限制可填的分数范围 */
        const b = bandOfTotal(S.total);
        S.grade = b ? b.name : '';
        onEdit();
      },
    });

    /* 自动档位：只读展示，随总分输入实时更新 */
    S.autoGrade = h('span', { class: 'tag plain' }, '未打分');
    S.autoGradeHint = h('span', { class: 'sub' }, `按分档区间自动判定（0~${scoreMax()} ${scoreUnit()} 均可输入）`);
    if (responseMode() === 'total_only') {
      bd.append(h('div', { class: 'total-box', style: { margin: '4px 0 12px', flexDirection: 'column', alignItems: 'stretch' } },
        h('div', { class: 'row between', style: { alignItems: 'baseline' } },
          h('div', {}, h('div', { class: 'sub', style: { fontSize: 'var(--fs-m)' }, }, `${objectLabel()}总分`), h('div', { class: 'sub' }, `0 ~ ${scoreMax()} ${scoreUnit()}`)),
          S.totalDisplay),
        h('div', { class: 'field', style: { marginBottom: 0 } }, h('label', {}, '总分（' + scoreUnit() + '）', h('span', { class: 'req' }, '*')), S.scoreInput),
        h('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } },
          h('span', { class: 'sub' }, '评定档位'), S.autoGrade, S.autoGradeHint)));
    } else {
      bd.append(genericResponsePane(ro));
    }

    /* 总体意见 */
    const opTa = h('textarea', { rows: 5, placeholder: '请给出综合评价', disabled: ro });
    opTa.value = S.opinion;
    opTa.addEventListener('input', () => { S.opinion = opTa.value; onEdit(); });
    bd.append(h('div', { class: 'field', style: { marginTop: '10px' } }, h('label', {}, '总体评审意见'), opTa));

    /* 便签：低频功能，挪到本区最下方并做视觉弱化（详见 CSS 的 .note-quiet）
       弱化的只是视觉权重，行为一行没改：边写边自动存、失焦即存、提交前冲一次、已提交也能补记 */
    S.noteInput = h('textarea', {
      rows: 2, maxlength: '2000', disabled: expired(),
      placeholder: '写给自己的备忘：想再核对的页码、待定的取舍…',
    });
    S.noteInput.value = S.note;
    S.noteTip = h('span', { class: 'note-quiet-tip' }, S.note ? `已存 ${S.note.length} 字` : '未填');
    S.noteInput.addEventListener('input', () => { S.note = S.noteInput.value; S.noteRev += 1; S.noteDirty = true; autoNote(); });
    S.noteInput.addEventListener('blur', () => { if (S.noteDirty) saveNote(true); });

    /* 已提交态只读回看 */
    if (!editable() && d.current) {
      const currentText = responseMode() === 'qualitative'
        ? `推荐意见「${d.current.overall_grade || d.current.result_json?.recommendation || '—'}」`
        : `总分 ${fmtN(d.current.total_score)} ${scoreUnit()} · 档位「${d.current.overall_grade || '—'}」`;
      bd.append(note(h('div', {},
        h('b', {}, '本人当时提交的评分（只读回看）：'),
        h('div', {}, `${currentText} · ${fmtDT(d.current.submitted_at)}`),
        h('div', { style: { marginTop: '6px', whiteSpace: 'pre-wrap' } }, d.current.overall_opinion || '（未填写总体意见）')), 'ok'));
    }

    /* 按钮组 */
    const saveBtn = h('button', { class: 'btn', disabled: ro, onclick: () => saveDraft(true) }, '暂存草稿');
    const submitBtn = h('button', { class: 'btn primary', disabled: ro, onclick: () => doSubmit(false) }, '正式提交');
    const wdBtn = h('button', { class: 'btn danger', disabled: expired(), onclick: withdraw }, '撤回修改');
    const hisBtn = h('button', { class: 'btn', onclick: loadRevisions }, '修订记录');
    S.autoTip = h('span', { class: 'sub' });
    bd.append(h('div', { class: 'row score-acts', style: { marginTop: '10px' } },
      saveBtn, submitBtn, taskIsSubmitted(d.task.status) ? wdBtn : null, hisBtn, S.autoTip));
    if (!editable()) bd.append(h('div', { class: 'sub', style: { marginTop: '6px' } }, '已提交任务为只读，撤回后方可修改'));
    bd.append(h('div', { class: 'sub', style: { marginTop: '8px' } }, '草稿仅本人可见，不进入汇总'));

    /* 便签在本区最末：一条虚线分隔 + 小字标签，不输入时几乎不占注意力 */
    bd.append(h('div', { class: 'note-quiet' },
      h('div', { class: 'note-quiet-hd' },
        h('span', {}, '我的便签'),
        h('span', { class: 'note-quiet-sub' }, '仅本人可见 · 不计入评审结果'),
        h('span', { style: { flex: '1' } }),
        S.noteTip,
        h('button', { class: 'note-quiet-act', disabled: expired(), title: '不点也会自动保存', onclick: () => saveNote(true) }, '保存')),
      S.noteInput));

    pane.append(bd);
    return pane;
  }

  function genericResponsePane(ro) {
    const indicators = (S.d.template && S.d.template.indicators) || [];
    const values = {}, fields = indicators.map(ind => {
      const current = S.items?.[ind.id] || S.items?.[ind.code] || {};
      values[ind.id] = current.value ?? current.score ?? '';
      const type = ind.value_type === 'bool' ? 'bool' : ind.value_type === 'choice' ? 'choice' : ind.value_type === 'boolean' ? 'bool' : ind.value_type === 'text' ? 'textarea' : 'num';
      return { key: String(ind.id), name: String(ind.id), label: ind.name, type, required: Number(ind.required) === 1,
        min: ind.min_score, max: ind.max_score, hint: ind.guide || '',
        options: Array.isArray(ind.options_json) ? ind.options_json : [] };
    });
    const host = h('div', { class: 'generic-response', style: { margin: '4px 0 12px' } },
      h('fieldset', { disabled: ro, style: { border: '0', padding: '0', margin: '0', minWidth: '0' } },
        renderSchemaForm(fields, values, (key, value) => {
          const ind = indicators.find(x => String(x.id) === String(key));
          const current = S.items?.[key] || {};
          S.items = { ...S.items, [key]: { indicator_id: key, value, comment: current.comment || '' } };
          onEdit();
        }, { compact: true })));
    if (responseMode() === 'indicator') host.append(note('各指标提交后由服务端按权重计算总分与档位。', 'info'));
    if (responseMode() === 'qualitative') {
      const opts = S.d.recommendation_options || (S.d.schema && S.d.schema.summary && S.d.schema.summary.recommendation && S.d.schema.summary.recommendation.options) || ['recommend', 'not_recommend'];
      const optionLabel = v => ({ recommend:'推荐', not_recommend:'不推荐', approve:'赞成', reject:'反对', abstain:'弃权', confirm:'确认', return:'退回', pass:'通过' })[v] || v;
      host.append(h('div', { class: 'field' }, h('label', {}, S.d.stage?.kind === 'confirmation' ? '确认意见' : S.d.stage?.kind === 'vote' ? '投票选项' : '推荐意见', h('span', { class: 'req' }, '*')),
        h('select', { disabled: ro, onchange: e => { S.recommendation = e.target.value; S.grade = e.target.value; onEdit(); } },
          h('option', { value: '' }, '请选择'), ...opts.map(v => h('option', { value: typeof v === 'string' ? v : v.value, selected: S.recommendation === (typeof v === 'string' ? v : v.value) }, typeof v === 'string' ? optionLabel(v) : v.label)))));
    }
    return host;
  }

  function refCard() {
    const items = refs();
    if (!items.length) return h('div');
    const box = h('div', { class: 'card', style: { marginBottom: '12px', background: 'var(--brand-50)', borderColor: 'var(--brand-100)' } },
      h('div', { class: 'card-hd' }, h('h3', {}, '评分参考维度'),
        h('span', { class: 'sub' }, bands().map(b => `${b.name} ${b.min_total}~${b.max_total}`).join(' · '))),
      h('div', { class: 'card-bd', style: { padding: '12px 14px' } },
        h('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '10px' } },
          ...items.map(it => {
            const w = Number(it.weight || 0);
            return h('div', { style: { background: '#fff', border: '1px solid var(--line)', borderRadius: 'var(--radius-s)', padding: '10px 12px' } },
              h('div', { style: { fontWeight: '700', fontSize: '15px', color: 'var(--brand-700)' } }, `${it.code ? it.code + ' · ' : ''}${it.name}`),
              h('div', { class: 'sub', style: { marginTop: '2px' } }, `参考占比 ${w > 0 ? Math.round(w * 100) + '%' : '—'}${it.max_score ? ' · 单项满分参考 ' + it.max_score + ' 分' : ''}`),
              it.guide ? h('div', { style: { marginTop: '6px', fontSize: 'var(--fs-m)', color: 'var(--ink-700)', lineHeight: '1.7' } }, it.guide) : null);
          }))));
    return box;
  }

  function onEdit() {
    S.dirty = true;
    S.rev += 1;
    updateScoreDisplay();
    if (S.autoTip) S.autoTip.textContent = '有修改待暂存…';
    if (editable() && !expired()) autoSave();
  }

  function autoSave() {
    cancelAutoSave();
    autoSaveTimer = setTimeout(() => { autoSaveTimer = null; if (sameAccount()) saveDraft(false); }, 2000);
  }

  function updateScoreDisplay() {
    if (!S.totalDisplay) return;
    const d = S.d;
    const ro = !editable();
    const shown = (S.total === null || S.total === undefined) ? (ro && d.current ? Number(d.current.total_score) : null) : Number(S.total);
    S.totalDisplay.textContent = shown === null || shown === undefined || Number.isNaN(shown) ? '—' : `${fmtN(shown)} / ${scoreMax()}`;
    /* 档位只由总分决定：输入多少分就是哪一档，界面不再提供手选档位，也不会因为选了某档而限制可输入的分数 */
    const b = bandOfTotal(shown);
    if (!ro) S.grade = b ? b.name : '';
    (S.bandLegend?.querySelectorAll?.('.b') || []).forEach(el => el.classList.toggle('on', !!b && el.dataset.band === b.name));
    if (S.autoGrade) {
      clear(S.autoGrade);
      S.autoGrade.append(b ? b.name : (shown === null || shown === undefined ? '未打分' : '未落档'));
      S.autoGrade.className = `tag ${b ? 'blue' : 'plain'}`;
    }
    if (S.autoGradeHint) {
      S.autoGradeHint.textContent = b
        ? `由总分 ${fmtN(shown)} ${scoreUnit()} 自动判定（${b.name} ${fmtN(b.min_total)}~${fmtN(b.max_total)}）`
        : `无需选择：直接输入 0 ~ ${scoreMax()} ${scoreUnit()} 的任意分数，档位随之变化`;
    }
  }

  /* ---------------- 草稿 / 提交 / 撤回 / 409 ---------------- */
  function draftPayload() {
    return { total_score: S.total === null || S.total === undefined || Number.isNaN(Number(S.total)) ? null : Number(S.total),
      overall_opinion: S.opinion || '', overall_grade: S.grade || null,
      items: Array.isArray(S.items) ? S.items : Object.values(S.items || {}), result: S.result || {}, recommendation: S.recommendation || null };
  }

  async function saveDraftNow(manual) {
    /* 已截止：草稿接口会 409，把它当成"无需保存"而不是失败，否则守卫会把站内导航永久拦住 */
    if (expired()) { if (manual) toastErr('评审已截止，草稿不能再改'); return true; }
    if (!editable()) { if (manual) toast('已提交任务请先撤回再修改', 'warn'); return true; }
    try {
      const rev = S.rev;
      const r = await api.put(`/api/review/task/${taskId}/draft`, { draft: draftPayload() });
      S.autoSaved = r.saved_at || hhmmss();
      if (S.rev === rev) {
        S.dirty = false;
        if (S.autoTip) S.autoTip.textContent = `已自动暂存 ${String(S.autoSaved).slice(11, 19) || S.autoSaved}`;
      } else if (S.autoTip) {
        /* 请求在途时又改了：旧响应不能清掉新的 dirty，否则离开守卫会以为已保存 */
        S.autoTip.textContent = '有新的修改待暂存…';
      }
      if (manual) toastOk('草稿已暂存（不进入汇总）');
      if (r.task_status && r.task_status !== S.d.task.status) S.d.task.status = r.task_status;
      return true;
    } catch (e) {
      if (S.autoTip) S.autoTip.textContent = '暂存失败：' + (e.message || '');
      toastErr(e.message || '草稿暂存失败');
      return false;
    }
  }

  function saveDraft(manual) {
    draftChain = draftChain.then(() => saveDraftNow(manual));
    return draftChain;
  }

  function submitBody(ack) {
    const b = { ...draftPayload(), batch_id: S.d.task.batch_id };
    if (ack) b.acknowledged = true;
    return b;
  }

  /**
   * 便签：独立入口 + 独立节流（1.2 秒无输入就存），停手即落库，不等"暂存草稿"那个 2 秒。
   * 服务端只覆盖 note 一个键，所以这一步绝不可能改到分数、意见或任务状态。
   */
  function autoNote() {
    if (expired()) return;
    cancelNoteSave();
    noteTimer = setTimeout(() => { noteTimer = null; if (sameAccount()) saveNote(false); }, 1200);
  }

  async function saveNoteNow(manual) {
    if (expired()) { if (manual) toastErr('评审已截止，便签也不能再改'); return true; }
    if (!S.noteDirty && !manual) return true;
    const text = String(S.note ?? '');
    try {
      const rev = S.noteRev;
      const r = await api.put(`/api/review/task/${taskId}/note`, { note: text });
      if (S.noteRev === rev) {
        S.noteDirty = false;
        if (S.noteTip) S.noteTip.textContent = text ? `已存 ${text.length} 字 ${String(r.saved_at || '').slice(11, 19)}` : '未填';
      } else if (S.noteTip) {
        S.noteTip.textContent = '有新的便签内容待保存…';
      }
      if (manual) toastOk('便签已保存（只有你自己看得到）');
      return true;
    } catch (e) {
      if (S.noteTip) S.noteTip.textContent = '未保存：' + (e.message || '');
      if (manual) toastErr(e.message || '便签保存失败');
      return false;
    }
  }

  function saveNote(manual) {
    noteChain = noteChain.then(() => saveNoteNow(manual));
    return noteChain;
  }

  async function doSubmit(acknowledged) {
    /* 双击/连点必须在**第一个 await 之前**挡住：先前先等草稿与便签保存、最后才禁用控件，
       两次点击都能通过入口，各自 api.idem() 生成新请求号，服务端便落成 v1、v2 两版，
       最终以哪一版为 current 取决于调度顺序。现在入口先立闸，失败路径由 finally 统一恢复。 */
    if (submitting) return;
    if (!editable()) { toast('已提交任务需先撤回再提交', 'warn'); return; }
    if (expired()) { toast('评审已截止，无法提交', 'err'); return; }
    if (responseMode() === 'total_only') {
      if (S.total === null || S.total === undefined || Number.isNaN(Number(S.total))) { toastErr(`请填写总分（0 ~ ${scoreMax()} ${scoreUnit()}）`); return; }
    } else {
      const missing = S.d.stage?.kind === 'review' ? ((S.d.template && S.d.template.indicators) || []).filter(ind => Number(ind.required) && !(S.items?.[ind.id] || S.items?.[ind.code])?.value && (S.items?.[ind.id] || S.items?.[ind.code])?.value !== false && (S.items?.[ind.id] || S.items?.[ind.code])?.value !== 0) : [];
      if (missing.length) { toastErr(`请填写：${missing.map(x => x.name).join('、')}`); return; }
      if (responseMode() === 'qualitative' && !S.recommendation) { toastErr('请选择推荐意见'); return; }
    }
    submitting = true;
    const actionGen = viewGen;
    const locks = [...wrap.querySelectorAll('.pane button, .pane input, .pane select, .pane textarea')];
    const prev = locks.map(el => el.disabled);
    locks.forEach(el => { el.disabled = true; });
    try {
      /* 提交前把在途草稿/便签按顺序落完；便签保存失败时终止提交，避免新便签随跳页丢失。 */
      cancelAutoSave();
      await draftChain;
      if (S.noteDirty) {
        const noteOk = await saveNote(false);
        if (noteOk === false) { toastErr('便签保存失败，本次评分未提交；请重试保存便签后再提交'); return; }
      }
      await noteChain;
      if (actionGen !== viewGen || !wrap.isConnected) return;
      /* 请求号绑定实际发送体：同体网络重试复用；ack 或评分内容一变就换新号。 */
      const body = submitBody(acknowledged);
      const bodyKey = JSON.stringify(body);
      if (!submitRid || submitBodyKey !== bodyKey) {
        submitRid = rid();
        submitBodyKey = bodyKey;
      }
      const r = await api.idem(`/api/review/task/${taskId}/submit`, body,
        { headers: { 'X-Request-Id': submitRid } });
      if (actionGen !== viewGen || !wrap.isConnected) return;
      submitRid = ''; submitBodyKey = '';
      cancelAutoSave();
      /* 重评提交在服务端落的是 resubmitted；按 origin 写本地状态，别一律写成 submitted */
      S.d.task.status = r.origin === 'recheck' ? 'resubmitted' : 'submitted';
      S.dirty = false; S.noteDirty = false;    /* 已提交=内容已落库，关页时不该再弹"未保存" */
      const warnN = (r.warnings || []).length;
      const resultText = responseMode() === 'total_only' ? `总分 ${fmtN(r.total)} ${scoreUnit()}` : `推荐意见「${r.grade || S.recommendation || '—'}」`;
      toastOk(`提交成功：${resultText}，第 v${r.ver_no} 版（${ORIGIN_LABEL[r.origin] || r.origin}）${warnN ? ` · ${warnN} 条提示` : ''}`);
      await advanceToNext(actionGen);
    } catch (e) {
      if (actionGen !== viewGen || !wrap.isConnected) return;
      if (e.status === 409 && (e.extra?.violations || e.extra?.need_ack !== undefined)) handleConflict(e, acknowledged);
      /* 评分校验失败的后端 400 只带单条中文 message，从不返回逐指标 problems；
         原先那个永远命不中的弹窗分支已删除，直接走 toast（口径与其它提交错误一致）。 */
      else toastErr(e.message || '提交失败');
    } finally {
      locks.forEach((el, i) => { el.disabled = prev[i]; });
      submitting = false;
    }
  }

  /**
   * 提交后自动切到下一个未评完的评审对象。
   * 排序沿用待评列表口径（需重评 → 待评审 → 进行中），排除本条；
   * 取不到未评项时留在本页并转为只读回看。
   */
  async function advanceToNext(actionGen) {
    let next = null, remaining = 0, fetched = false;
    try {
      const d = await api.get('/api/review/tasks', { batch_id: S.d.batch.id, status: 'open' });
      const open = (d.tasks || []).filter(t => t.task_id !== taskId);
      /* 顺序沿用服务端 TASK_ORDER_BY，前端不再重排 */
      next = open[0] || null;
      remaining = open.length;
      fetched = true;
    } catch { /* 取不到未评项就留在本页，不打断提交结果 */ }
    if (actionGen !== viewGen || !wrap.isConnected) return;
    /* 取数失败 ≠ 全部评完：不能清角标、更不能报“已评完”，否则专家会漏评。 */
    if (!fetched) {
      ctx.syncPending();
      toast('提交已成功，但未能确认剩余待评任务；请到待评列表查看', 'warn', 4200);
      await load();
      return;
    }
    /* 提交已落库，/tasks?status=open 返回的即为「除本条之外」仍未评完的任务 */
    if (next) {
      ctx.setPending(remaining);
      if (actionGen !== viewGen || !wrap.isConnected) return;
      toastOk(`已切换到下一个未评完的评审对象：${String(next.title || '').slice(0, 24)}${String(next.title || '').length > 24 ? '…' : ''}（还剩 ${remaining} 项待评）`);
      ctx.go('console', { task: next.task_id });
      return;
    }
    ctx.setPending(0);
    toast('本组分配给你的' + objectLabel() + '已全部评完', 'ok', 4200);
    await load();
  }

  function handleConflict(e, alreadyAck) {
    const ex = e.extra || {};
    const violations = ex.violations || [];
    const advice = ex.advice || [];
    const stats = ex.stats || {};
    const needAck = !!ex.need_ack;
    const statRow = h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '6px' } },
      tag(`本人本届次已评 ${stats.count ?? '—'} 项总分`),
      tag(`极差 ${stats.spread ?? '—'}`),
      tag(`标准差 ${stats.std ?? '—'}`),
      tag(`同档占比 ${stats.bandRatio !== undefined && stats.bandRatio !== null ? Math.round(stats.bandRatio * 100) + '%' : '—'}`));
    const body = h('div', {},
      note(h('div', {}, h('b', {}, e.message || '提交被拦截'),
        h('div', { class: 'sub' }, needAck
          ? '非硬性阻断，可返回修改或确认后提交'
          : '阻断校验，确认也无法提交')),
        needAck ? 'warn' : 'danger'),
      statRow,
      h('div', { style: { marginTop: '10px' } }, table({
        compact: true,
        columns: [
          { title: '校验项', width: '170px', render: v => v.key },
          { title: '级别', width: '80px', render: v => pill(v.action === 'block' ? '阻断' : '提示', v.action === 'block' ? 'danger' : 'warn') },
          { title: '说明', render: v => v.message },
        ],
        rows: violations, empty: '无明细',
      })),
      advice.length ? h('div', { style: { marginTop: '10px' } }, h('b', {}, '调整建议'), h('ul', {}, ...advice.map(a => h('li', {}, a)))) : null);
    const ft = h('div', { class: 'row end' });
    const dlg = modal({ title: '提交前校验提示', size: 'wide', body, footer: ft });
    ft.append(h('button', { class: 'btn', onclick: () => dlg.close() }, '返回修改'));
    if (needAck && !alreadyAck) {
      ft.append(h('button', { class: 'btn primary', onclick: () => { dlg.close(); doSubmit(true); } }, '我确认无误，仍然提交'));
    } else if (!needAck) {
      ft.append(h('span', { class: 'sub' }, '阻断校验，需调整分值或档位'));
    }
  }

  function withdraw() {
    formModal({
      title: '撤回已提交评分',
      intro: '撤回后原提交转入历史，总分/档位/意见恢复到草稿',
      fields: [{ name: 'reason', label: '撤回原因', type: 'textarea', required: true, colspan: true, placeholder: '例如：复核后发现总分给得偏高，需下调' }],
      submitText: '确认撤回',
      onSubmit: async v => {
        const r = await api.idem(`/api/review/task/${taskId}/withdraw`, { reason: v.reason });
        toastOk(`已撤回第 v${r.ver_no ?? ''} 版评分，总分/档位/意见已恢复到草稿`);
        await load();
      },
    });
  }

  /* ---------------- 修订记录 ---------------- */
  async function loadRevisions() {
    const body = h('div', {},
      h('div', { class: 'sub', style: { marginBottom: '8px' } }, '仅显示本人提交与修订轨迹'),
      h('b', {}, '提交版本'),
      table({
        compact: true,
        columns: [
          { title: '版本', render: r => tag('v' + r.ver_no, r.status === 'current' ? 'blue' : 'plain') },
          { title: '状态', render: r => pill(({ current: '当前有效', history: '历史', withdrawn: '已撤回' })[r.status] || r.status, r.status === 'current' ? 'ok' : 'grey') },
          { title: '总分', mono: true, align: 'right', render: r => fmtN(r.total_score) },
          { title: '档位', render: r => r.overall_grade || '—' },
          { title: '来源', render: r => ORIGIN_LABEL[r.origin] || r.origin || '—' },
          { title: '提交时间', render: r => fmtDT(r.submitted_at) },
          { title: '备注', render: r => r.note || '—' },
        ],
        rows: S.d.history || [], empty: '尚无提交记录',
      }),
      h('div', { id: 'rev-host', style: { marginTop: '12px' } }, h('div', { class: 'skel' })));
    const dlg = modal({ title: '评分修订记录', size: 'wide', body });
    try {
      const r = await api.get(`/api/review/task/${taskId}/revisions`);
      /* 弹层可能已被 Esc/遮罩关掉：节点已卸载，别再往里写 */
      if (!dlg.el.isConnected) return;
      const host = dlg.el.querySelector('#rev-host');
      clear(host).append(h('b', {}, '修订轨迹（版本间差异）'),
        table({
          compact: true,
          columns: [
            { title: '原版本', render: x => 'v' + x.from_ver },
            { title: '新版本', render: x => 'v' + x.to_ver },
            { title: '原总分', mono: true, align: 'right', render: x => fmtN(x.old_total) },
            { title: '新总分', mono: true, align: 'right', render: x => fmtN(x.new_total) },
            { title: '变化', mono: true, align: 'right', render: x => { const dv = Number(x.new_total) - Number(x.old_total); return (dv > 0 ? '+' : '') + fmtN(dv); } },
            { title: '原因', render: x => x.reason || '—' },
            { title: '时间', render: x => fmtDT(x.acted_at) },
          ],
          rows: r.revisions || [], empty: '尚无修订记录',
        }));
    } catch (e) {
      if (!dlg.el.isConnected) return;
      clear(dlg.el.querySelector('#rev-host')).append(note('修订轨迹加载失败：' + (e.message || ''), 'warn'));
    }
  }

  /* ---------------- 评审对象信息（参考）：基本信息七项 + 完成人 / 完成单位明细 ---------------- */
  async function openProject() {
    const body = h('div', {}, h('div', { class: 'skel' }));
    const dlg = modal({ title: '评审对象信息（评审参考，非待评审材料）', size: 'xwide', body });
    let d;
    try { d = await api.get(`/api/review/task/${taskId}/project`); }
    catch (e) {
      if (dlg.el.isConnected) clear(body).append(note('加载失败：' + (e.message || ''), 'danger'));
      return;
    }
    if (!dlg.el.isConnected) return;               // 弹层已关，不再写已卸载节点
    const p = d.project || {};
    const label = d.schema?.labels?.object || d.schema?.meta?.object_label || '评审对象';
    dlg.el.querySelector('.modal-hd h3').textContent = `${label}信息（评审参考，非待评审材料）`;
    const generic = label !== '评审对象';
    const kv = (k, v) => h('div', { class: 'kv' }, h('span', { class: 'k' }, k), h('span', {}, (v === null || v === undefined || v === '') ? '—' : v));
    const show = {
      title: () => h('b', {}, p.title),
      first_member_name: () => p.first_member_name,
      members_text: () => p.members_text,
      category_code: () => (p.category_code ? `${p.category_code} ${categoryLabel(p.category_code) || ''}`.trim() : null),
      practice_years: () => (p.practice_years == null ? null : `${p.practice_years} 年`),
      is_reform_outcome: () => (p.is_reform_outcome ? '是' : '否'),
    };
    /* 专家端只显示组内序号（本组内第几项），不展示管理员导入时的原始序号 */
    const fields = (generic ? (d.schema?.fields || []) : baseInfoFields()).map(f => {
      if (f.key === 'recommend_seq') return { ...f, label: '组内序号', key: 'group_seq' };
      return f;
    });
    const fieldValue = f => {
      const col = f.project_column || (String(f.storage || '').startsWith('project.') ? String(f.storage).slice(8) : '');
      const raw = col ? p[col] : p.fields?.[f.key];
      return (show[f.key] || (() => raw))();
    };
    clear(body).append(
      note(h('div', {}, h('b', {}, `${label}基本信息由管理端导入，只读展示`),
        h('span', {}, generic ? '详细评审依据以右侧配置材料为准。' : '主材料正文、获奖与推广应用等详细内容以右侧「主材料 / 附件材料」PDF 为准。')), 'warn'),
      h('div', { class: 'grid c2', style: { marginTop: '10px' } },
        h('div', {}, ...fields.map(f => kv(f.label, fieldValue(f)))),
        generic ? null : h('div', {},
          kv('推荐单位', p.recommend_unit), kv('参与单位', p.member_units))),
      generic ? null : h('div', { style: { marginTop: '12px' } }, h('b', {}, '完成人'),
        table({ compact: true, columns: [{ title: '#', render: x => x.ordinal }, { title: '姓名', render: x => x.name }, { title: '工作单位', render: x => x.work_unit || '—' }, { title: '职称', render: x => x.prof_title || '—' }, { title: '主要贡献', render: x => x.contribution || '—' }], rows: d.members || [], empty: '无' })),
      generic ? null : h('div', { style: { marginTop: '14px' } }, h('b', {}, '完成单位'),
        table({ compact: true, columns: [{ title: '#', render: x => x.ordinal }, { title: '单位', render: x => x.name }, { title: '主管部门', render: x => x.competent_dept || '—' }, { title: '贡献', render: x => x.contribution || '—' }], rows: d.units || [], empty: '无' })),
      h('div', { class: 'sub', style: { marginTop: '10px' } }, '管理端导入，评审端只读'));
  }
}
