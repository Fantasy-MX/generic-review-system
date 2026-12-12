/**
 * GB 级材料包的导入流程（管理端「② 导入材料」的大包通道）
 *
 * 与单次上传通道的区别只在"怎么走"，判定口径由服务端给出（/api/import/limits）：
 *   小包（≤ 单次上传上限）→ 仍走原来的表单解析/导入，一次请求看完结果；
 *   大包 → 分片续传上传 → 建立导入作业（只出计划，不写版本）→ 管理员确认 → 分批推进 → 收尾。
 *
 * 这里的每个界面状态都来自服务端数据库（会话的已收分片、作业的条目状态），
 * 所以关掉页面、刷新、换浏览器、别人也在点"继续"，都不会出现"前端进度和服务端不一致"。
 */
import { api } from './api.js';
import {
  h, clear, put, bar, tag, note, table, stat, fmtSize, toastOk, toastErr, confirmBox,
} from './ui.js';
import {
  uploadPackage, planImportJob, advanceImportJob, retryImportJob, finishImportJob,
  cancelImportJob, findResumable, abortUpload, fmtProgressLine,
} from './upload.js';
import { KIND_LABEL, itemStatusLabel, importActionLabel, labelsOf, overwriteModeLabel, batchLabel } from './domain.js';

/**
 * 条目状态的着色属于界面（标签文案由服务端字典下发），只在这里维护"用什么颜色"。
 * 三种"没动手"的状态要一眼分开：unchanged 是内容本来一样，kept 是评审已开始不许动，
 * declined 是管理员自己选了不覆盖——后两种都要看得出材料其实还是库里那一份。
 */
const ITEM_CLS = {
  pending: 'grey', doing: 'blue', done: 'ok', replaced: 'warn', unchanged: 'grey',
  kept: 'sub', declined: 'sub', skipped: 'sub', failed: 'danger', cancelled: 'grey',
};
/** 同名文件的两种处理口径（第三种 ids 逐条指定属于小包通道的行级勾选，作业通道按整体表态） */
const OVERWRITE_CHOICES = ['all', 'none'];

/**
 * @param {{ctx:object, out:HTMLElement, err:HTMLElement, stepTip:HTMLElement, after?:Function, onState?:Function}} opt
 */
export function createBigImportFlow(opt) {
  const { ctx, out, err, stepTip } = opt;
  const st = { file: null, uploadId: null, jobId: null, plan: null, running: false, stop: false, itemPage: 1, itemStatus: '', job: null, fileOverwrite: '' };

  const setState = s => opt.onState && opt.onState(s);
  const setBusy = busy => { st.running = busy; setState({ busy }); };

  /* ---------- 进度区（上传与推进共用） ---------- */
  const progBar = bar(0);
  const progLine = h('div', { class: 'sub' }, '');
  const resumeTip = h('div', { class: 'sub mt2' }, '');
  const progBox = h('div', { class: 'mt2' }, progBar, progLine, resumeTip);
  const drawProgress = p => {
    progBar.replaceChildren(h('i', { class: p.phase === 'advance' ? 'ok' : '', style: { width: `${Math.max(0, Math.min(100, Number(p.percent) || 0))}%` } }));
    progBar.setAttribute('aria-valuenow', String(Math.round(Number(p.percent) || 0)));
    progLine.textContent = fmtProgressLine(p) || progLine.textContent;
    /* 续传提示单独占一行：进度行每 200ms 就覆写一次，写在里面等于看不见 */
    if (p.phase === 'upload' && p.reused && typeof p.missingAtStart === 'number') {
      resumeTip.textContent = `断点续传：服务端已收到 ${p.totalParts - p.missingAtStart} 片，本次只补剩下 ${p.missingAtStart} 片（已传的不会重传）。`;
    }
  };

  /* ---------- 第 ① 步：分片上传 + 建立作业（只出计划） ---------- */
  async function run() {
    if (!st.file) return;
    err.textContent = ''; st.stop = false; setBusy(true);
    resumeTip.textContent = '';
    clear(out).append(
      h('div', { class: 'row between' },
        h('b', {}, `正在上传：${st.file.name}（${fmtSize(st.file.size)}）`),
        h('button', { class: 'btn sm ghost', onclick: () => { st.stop = true; } }, '中止上传')),
      progBox,
      h('div', { class: 'sub mt2' }, '分片续传：网络中断后重新点击即可从断点继续；已传分片不会重复传。'));
    stepTip.textContent = '第 1 步：上传材料包（分片，可续传）';
    setState({ canCommit: false, commitLabel: '② 确认并分批导入' });
    try {
      const pending = await findResumable(ctx.store.batchId);
      const prev = pending.find(s => s.file_name === st.file.name && Number(s.size_bytes) === Number(st.file.size));
      if (prev) {
        progLine.textContent = `检测到上次未完成的上传（已收 ${prev.received?.length || 0}/${prev.chunk_total} 片），本次只补缺失分片…`;
      }
      const up = await uploadPackage({
        batchId: ctx.store.batchId, file: st.file,
        onProgress: drawProgress, shouldStop: () => st.stop,
      });
      st.uploadId = up.uploadId;
      progBox.append(h('div', { class: 'sub mt2' }, `已合并为完整包：${fmtSize(Number(up.session.size_bytes || st.file.size))}`));

      drawProgress({ phase: 'plan', percent: 100 });
      stepTip.textContent = '第 2 步：核对挂接计划，确认后开始导入';
      const plan = await planImportJob(ctx.store.batchId, st.uploadId);
      st.plan = plan; st.jobId = plan.id; st.fileOverwrite = '';
      renderPlan();
      toastOk(`解析完成：本批将导入 ${plan.total_items ?? 0} 份材料文件`);
    } catch (e) {
      err.textContent = e.message;
      clear(out).append(note(`上传或解析失败：${e.message}`, 'danger'),
        h('div', { class: 'sub mt2' }, '已传分片保留在服务端（默认 24 小时），修好后重新点击「① 上传并解析」会自动续传。'));
      setState({ canRun: !!st.file, canCommit: false });
    } finally { setBusy(false); }
    syncCommitState();
    setState({ canRun: true });
  }

  /* ---------- 计划视图 ---------- */
  /** 还需要管理员表态的同名文件份数（已表态过则为 0，服务端记的那份决定为准） */
  const undecidedReplaces = () => (st.plan?.overwrite ? 0 : Number(st.plan?.needs_overwrite_decision ?? st.plan?.stats?.will_replace ?? 0));
  const canCommitNow = () => !!st.plan && Number(st.plan.total_items || 0) > 0 && undecidedReplaces() === 0;
  function syncCommitState() {
    setState({ canCommit: canCommitNow(), commitLabel: st.jobId && st.plan?.overwrite ? '继续导入' : '② 确认并分批导入' });
  }

  /**
   * 包内有同名文件时的表态区。评审未开始的覆盖不记录历史版本，是不可逆的一步，
   * 所以这里不给默认值：没选就不能开始导入（服务端同样会拦住）。
   */
  function overwriteBlock() {
    const s = st.plan?.stats || {};
    const n = Number(s.will_replace ?? 0);
    if (st.plan?.overwrite) {
      return note(h('div', {},
        h('b', {}, `包内 ${n} 份同名文件已确认处理方式：${st.plan.overwrite.mode_label}`),
        h('div', { class: 'sub' }, `确认时间 ${st.plan.overwrite.decided_at || '—'}。一个作业只表态一次，如需改换做法请放弃本作业后用新的压缩包重新发起。`)));
    }
    if (!n) return null;
    const box = h('div', { class: 'col mt2' }, ...OVERWRITE_CHOICES.map(v => h('label', { class: 'row' },
      h('input', {
        type: 'radio', name: `big-overwrite-${st.jobId}`, value: v, checked: st.fileOverwrite === v,
        onchange: e => { st.fileOverwrite = e.target.value; syncCommitState(); },
      }),
      h('b', {}, overwriteModeLabel(v)),
      h('span', { class: 'sub' }, v === 'all'
        ? `库里这 ${n} 份文件将被包内同名文件替换，且不留历史版本；未派发的评审对象随时可以在材料页重传`
        : `这 ${n} 份文件不写入，库里保持原样；只把缺失的材料挂上去`))));
    return note(h('div', {},
      h('b', {}, `包内有 ${n} 份文件与库中当前版内容不同（涉及 ${s.replace_projects ?? 0} 项评审对象）——先选怎么处理，再开始导入`),
      h('div', { class: 'sub' }, '本届次评审尚未开始，覆盖同名文件不会记录历史版本；评审已开始的评审对象一律不碰已有文件。'),
      box), 'warn');
  }

  function renderPlan() {
    const s = st.plan.stats || {};
    const host = h('div');
    host.append(h('div', { class: 'grid c6' },
      stat('评审对象', s.projects_total ?? 0),
      stat('包内文件夹', s.folders_total ?? 0),
      h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '匹配上项目'), h('div', { class: 'v' }, s.folders_matched ?? 0)),
      h('div', { class: `stat ${s.unmatched_folders?.length ? 'danger' : ''}` }, h('div', { class: 'k' }, '未找到对应项目'), h('div', { class: 'v' }, s.unmatched_folders?.length ?? 0)),
      h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '本批待导入材料'), h('div', { class: 'v' }, st.plan.total_items ?? 0)),
      h('div', { class: 'stat' }, h('div', { class: 'k' }, '内容一致（跳过）'), h('div', { class: 'v' }, s.unchanged ?? 0))));
    /* 阶段口径由服务端判定并随计划下发：界面只报"这一批落在哪个阶段、各是多少份"，不自己推断 */
    host.append(note(h('div', {},
      h('b', {}, `本届次状态：${batchLabel(s.batch_status) || s.batch_status || '—'} · ${s.review_started ? '评审已开始' : '评审未开始'}`),
      h('div', { class: 'sub' }, s.review_started
        ? `评审已开始：包内与库中同名的文件 ${Number(s.will_keep ?? 0)} 份不改动，只把缺的那份挂上；需要更换已有文件请在该评审对象的材料页单份上传新版本（记历史版本并触发评委重评）。`
        : `评审未开始：新增 ${st.plan.total_items ?? 0} 份；同名文件 ${Number(s.will_replace ?? 0)} 份经确认后覆盖且不记录历史版本。`))));

    const ob = overwriteBlock();
    if (ob) host.append(ob);
    if ((s.warnings || []).length) host.append(note(h('ul', {}, ...s.warnings.map(w => h('li', {}, w))), 'warn'));
    if (s.would_recheck) host.append(note(`${s.would_recheck} 项评审对象已在评审中或已完成：新内容有变化时会追加版本并把已提交评分的专家转为需重评。`, 'warn'));
    if ((s.unmatched_folders || []).length) {
      host.append(h('h4', { style: { margin: '16px 0 6px' } }, `未找到对应项目的文件夹（${s.unmatched_folders.length} 个，本次不入库）`),
        table({ compact: true, columns: [
          { title: '文件夹', width: '300px', render: f => h('b', {}, f.name) },
          { title: '内含文件', width: '100px', align: 'right', mono: true, render: f => `${f.file_count ?? 0} 个` },
          { title: '原因与建议', render: f => h('span', { class: 'err-text' }, f.reason || '未匹配') },
        ], rows: s.unmatched_folders }));
    }
    host.append(h('h4', { style: { margin: '16px 0 6px' } }, '本批导入范围（逐条状态实时更新）'), itemsHost);
    clear(out).append(progBox, host);
    loadItems();
    syncCommitState();
  }

  /* ---------- 条目清单 ---------- */
  const itemsHost = h('div');
  let itemsSeq = 0;                       // 世代号：节流刷新与手工翻页并发时，晚到的旧响应必须丢弃
  async function loadItems() {
    if (!st.jobId) return;
    const seq = ++itemsSeq;
    const wantPage = st.itemPage;         // 回到本函数时页码可能已被用户改过，按发起那一刻的页渲染
    let d;
    try {
      d = await api.get(`/api/import/jobs/${st.jobId}/items`, { page: wantPage, size: 20, status: st.itemStatus || undefined });
    } catch (e) { if (seq === itemsSeq) clear(itemsHost).append(note(`条目清单读取失败：${e.message}`, 'danger')); return; }
    if (seq !== itemsSeq) return;
    const sum = Object.fromEntries((d.statuses || []).map(x => [x.status, Number(x.c)]));
    const pages = Math.max(1, Math.ceil(d.total / d.size));
    clear(itemsHost).append(
      h('div', { class: 'row' },
        h('select', { class: 'sm', onchange: e => { st.itemStatus = e.target.value; st.itemPage = 1; loadItems(); } },
          h('option', { value: '' }, '全部状态'),
          ...Object.entries(labelsOf('import_item_status')).filter(([k]) => sum[k]).map(([k, v]) => h('option', { value: k, selected: st.itemStatus === k }, `${v}（${sum[k]}）`))),
        h('span', { class: 'sub' }, `共 ${d.total} 条 · ${wantPage} / ${pages}`),
        h('button', { class: 'btn sm ghost', disabled: wantPage <= 1, onclick: () => { st.itemPage -= 1; loadItems(); } }, '上一页'),
        h('button', { class: 'btn sm ghost', disabled: wantPage >= pages, onclick: () => { st.itemPage += 1; loadItems(); } }, '下一页'),
        h('button', { class: 'btn sm ghost', onclick: () => loadItems() }, '刷新')),
      table({ className: 'compact', columns: [
        { title: '#', width: '54px', mono: true, render: x => x.ordinal },
        { title: '原始序号', width: '84px', mono: true, render: x => x.recommend_seq ?? '—' },
        { title: '评审对象名称', width: '230px', render: x => x.title || '—' },
        { title: '匹配文件夹', width: '200px', render: x => x.folder || '—' },
        { title: '材料', width: '80px', render: x => tag(KIND_LABEL[x.kind] || x.kind || '—', 'grey') },
        { title: '文件', render: x => h('span', { class: 'sub', title: x.file_path || '' }, `${x.file_name || '—'}${x.size_bytes ? ` · ${fmtSize(Number(x.size_bytes))}` : ''}`) },
        { title: '处理', width: '120px', render: x => {
          const shown = (x.status === 'done' || x.status === 'replaced') && x.ver_no;
          return h('div', {}, tag(itemStatusLabel(x.status), ITEM_CLS[x.status] || 'grey'), shown ? h('div', { class: 'sub' }, `v${x.ver_no}`) : null);
        } },
        { title: '方式/说明', width: '220px', render: x => h('span', { class: x.error ? 'err-text' : 'sub' },
          x.error || importActionLabel(x.action) || (x.status === 'unchanged' ? '与库里当前版一致' : '—')) },
      ], rows: d.items, empty: '本批没有条目' }));
  }

  /* ---------- 第 ② 步：确认后分批推进 ---------- */
  async function commit() {
    if (!st.jobId) return;
    err.textContent = ''; st.stop = false;
    const s = st.plan?.stats || {};
    /* 有同名文件却没表态：不放行。服务端同样会拦住这次推进，两边都拦是为了"点了才开始想"不可能发生 */
    if (undecidedReplaces() > 0 && !st.fileOverwrite) {
      err.textContent = `包内有 ${undecidedReplaces()} 份文件与库中当前版不同，请先在计划里选择同名文件的处理方式（覆盖不记录历史版本，必须由管理员明确表态）`;
      renderPlan();
      return;
    }
    const willRep = st.fileOverwrite === 'all' ? Number(s.will_replace ?? 0) : 0;
    const okGo = await confirmBox({
      title: '确认分批导入材料', okText: '开始导入',
      message: `将导入 ${st.plan?.total_items ?? 0} 份材料文件（${s.will_attach ?? 0} 项评审对象）；内容一致的 ${s.unchanged ?? 0} 份自动跳过；未匹配项目的文件夹 ${s.unmatched_folders?.length ?? 0} 个不入库。`
        + (willRep ? `\n其中 ${willRep} 份同名文件按你的选择覆盖库中当前版——评审未开始，这些覆盖不记录历史版本，覆盖后旧文件不再可查。` : '')
        + (st.fileOverwrite === 'none' && Number(s.will_replace ?? 0) ? `\n按你的选择，${s.will_replace} 份同名文件保持库中当前版不写入，只补挂缺失的材料。` : '')
        + (Number(s.will_keep ?? 0) ? `\n评审已开始的评审对象有 ${s.will_keep} 份同名文件不改动（换版本请在材料页单份上传）。` : ''),
      detail: '导入按批推进，每批之间可随时中止，已入库的部分保留有效；中止或掉线后重新点击「继续导入」从断点接着跑，不会重复建版本。',
    });
    if (!okGo) return;
    setBusy(true);
    setState({ canCommit: false, canRun: false, commitLabel: '继续导入' });
    stepTip.textContent = '第 3 步：分批导入中（每批一个请求，可随时中止）';
    clear(err);
    try {
      const last = await advanceImportJob({
        jobId: st.jobId, onProgress: p => { drawProgress(p); loadItemsSoft(); }, shouldStop: () => st.stop,
        fileOverwrite: st.plan?.overwrite ? '' : st.fileOverwrite,
      });
      st.job = last; st.plan = last;
      const failed = (last?.by_status || {}).failed || 0;
      const left = (last?.by_status || {}).pending || 0;
      if (failed || left) {
        renderStuck(failed, left);
        if (failed) toastErr(`有 ${failed} 条材料导入失败，可在清单里查看原因并重试`);
        else toastOk(`已按你的要求中止：完成 ${last?.progress?.items_settled ?? 0}/${last?.progress?.items_total ?? 0} 条`);
        setState({ canCommit: true, canRun: true, commitLabel: '继续导入' });
      } else {
        await doFinish();
      }
    } catch (e) {
      err.textContent = e.message;
      clear(out).append(progBox, note(`导入中断：${e.message}`, 'danger'),
        h('div', { class: 'sub mt2' }, '已入库的材料版本保留有效。点「继续导入」从断点接着推进即可（不需要重传包）。'),
        itemsHost);
      loadItems();
      setState({ canCommit: true, canRun: true, commitLabel: '继续导入' });
    } finally { setBusy(false); }
  }

  let softTimer = null;
  const loadItemsSoft = () => {                 // 推进时不刷屏刷新清单，节流到 ~1.5s 一次
    clearTimeout(softTimer);
    softTimer = setTimeout(loadItems, 1500);
  };

  function renderStuck(failed, left) {
    const p = st.job?.progress || {};
    put(clear(out), progBox,
      h('div', { class: 'grid c3' },
        stat('已完成', `${p.items_settled ?? 0} / ${p.items_total ?? 0}`, '', 'ok'),
        h('div', { class: `stat ${failed ? 'danger' : ''}` }, h('div', { class: 'k' }, '失败条目'), h('div', { class: 'v' }, failed)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '待处理'), h('div', { class: 'v' }, left))),
      failed ? h('div', { class: 'row mt2' },
        h('button', { class: 'btn', onclick: () => doRetry() }, '重试失败条目'),
        h('button', { class: 'btn ghost', onclick: () => doCancel() }, '放弃本批并清理暂存包')) : null,
      h('h4', { style: { margin: '14px 0 6px' } }, '失败条目（可定位到具体评审对象与文件）'),
      table({ compact: true, columns: [
        { title: '#', width: '54px', mono: true, render: x => x.ordinal },
        { title: '评审对象', render: x => `${x.recommend_seq ?? '—'} ${x.title || ''}` },
        { title: '材料', width: '80px', render: x => KIND_LABEL[x.kind] || x.kind },
        { title: '文件', width: '200px', render: x => x.file_name || '—' },
        { title: '已试', width: '60px', mono: true, render: x => x.attempts },
        { title: '原因', render: x => h('span', { class: 'err-text' }, x.error || '—') },
      ], rows: (st.job?.failing || []).filter(x => x.status === 'failed'), empty: '没有最终失败的条目' }),
      itemsHost);
    loadItems();
  }

  async function doRetry() {
    err.textContent = '';
    try {
      await retryImportJob(st.jobId);
      await commit();
    } catch (e) { err.textContent = e.message; toastErr(e.message); }
  }

  async function doCancel() {
    try {
      await cancelImportJob(st.jobId, '管理员在导入过程中放弃本批');
      if (st.uploadId) await abortUpload(st.uploadId);
      clear(out).append(note('本批已放弃：已入库的材料版本保留有效，暂存包已清理。', 'warn'));
      setState({ canCommit: false, canRun: true, commitLabel: '② 确认并分批导入' });
      opt.after && opt.after();
    } catch (e) { err.textContent = e.message; toastErr(e.message); }
  }

  async function doFinish() {
    drawProgress({ phase: 'finish', percent: 100 });
    let d;
    try { d = await finishImportJob(st.jobId); } catch (e) {
      err.textContent = e.message;
      clear(out).append(note(`收尾失败：${e.message}`, 'danger'), itemsHost);
      loadItems();
      throw e; // 交给外层恢复“继续导入”状态，避免按钮永久禁用
    }
    st.job = d;
    const p = d.progress || {};
    const bs = d.by_status || {};
    const w = d.written || {};
    const u = d.untouched || {};
    put(clear(out),
      h('div', { class: 'grid c4' },
        h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '已导入材料'), h('div', { class: 'v' }, w.attached ?? bs.done ?? 0)),
        h('div', { class: `stat ${w.replaced ? 'warn' : ''}` }, h('div', { class: 'k' }, '同名覆盖（不记历史）'), h('div', { class: 'v' }, w.replaced ?? bs.replaced ?? 0)),
        stat('内容一致跳过', (u.unchanged ?? w.unchanged ?? bs.unchanged) ?? 0),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '释放暂存空间'), h('div', { class: 'v' }, fmtSize(d.freed_bytes ?? 0)))),
      /* 三种"没动"必须分别说清：评审已开始不碰、管理员自己选了不覆盖、包里本来就没这份 */
      (Number(u.kept || bs.kept || 0) + Number(bs.declined || 0) > 0 ? note(h('div', {},
        h('b', {}, '本批未写入的已有文件：'),
        Number(u.kept || bs.kept || 0) > 0
          ? h('div', { class: 'sub' }, `${u.kept ?? bs.kept} 份属于评审已开始的评审对象，保持库中当前版；需要更换请在该评审对象的材料页单份上传新版本（记历史版本并触发评委重评）。`)
          : null,
        Number(bs.declined || 0) > 0
          ? h('div', { class: 'sub' }, `${bs.declined} 份按你确认的处理方式保留库中当前版（覆盖不记录历史版本，故未写入）。`)
          : null), 'warn') : null),
      d.readiness ? note(h('div', {},
        h('b', {}, d.readiness.ok ? '派发前校验已通过' : '还差最后几步就能派发：'),
        h('span', {}, d.readiness.ok ? '现在可以去「分组与评委 → 派发任务」。' : `未通过项：${(d.readiness.blocking || []).join('、')}`)),
        d.readiness.ok ? 'ok' : 'warn') : null,
      h('div', { class: 'sub mt2' }, `共 ${p.items_total ?? 0} 条，已全部落定；暂存包已删除，材料本体已存入材料仓。`),
      itemsHost);
    stepTip.textContent = `导入完成：入库 ${w.attached ?? bs.done ?? 0} 份，同名覆盖 ${w.replaced ?? bs.replaced ?? 0} 份`;
    setState({ canCommit: false, canRun: true, commitLabel: '② 确认并分批导入' });
    toastOk(`材料导入完成：入库 ${w.attached ?? bs.done ?? 0} 份，覆盖 ${w.replaced ?? bs.replaced ?? 0} 份，内容一致跳过 ${w.unchanged ?? bs.unchanged ?? 0} 份`);
    opt.after && opt.after();
    loadItems();
  }

  /* ---------- 页面重进时接回上次没跑完的作业 ---------- */
  async function resumeNotice() {
    try {
      const d = await api.get('/api/import/jobs', { batch_id: ctx.store.batchId });
      const open = (d.jobs || []).find(x => x.status === 'planned' || x.status === 'running');
      if (!open) return null;
      st.jobId = open.id; st.job = open; st.plan = open; st.fileOverwrite = '';
      /* 零条目作业：全部内容一致或已选择保留，本来就没有可写入的条目。
         过去这里直接 return null，管理员只看到"解析完成但不能继续"，重进又找不到作业。
         不新增二次确认，只把状态说清并给出既有的「放弃并清理」入口。 */
      if (open.status === 'planned' && !Number(open.total_items || 0)) {
        return h('div', {}, note(h('div', {},
          h('b', {}, '本批无需写入：'),
          h('div', { class: 'sub' }, '解析结果里没有需要新增或替换的条目（内容与库中一致，或都选择了保留当前版）。'),
          h('div', { class: 'sub' }, '可以直接「放弃并清理」结束这批作业；已入库的材料不受影响。'),
          h('div', { class: 'row mt2' },
            h('button', { class: 'btn sm ghost', onclick: async () => { await doCancel(); } }, '放弃并清理')))));
      }
      /* 同名文件的覆盖方式记在服务端，接回作业时一并带回来：界面显示已定的口径，不重复问第二遍 */
      const pending = Number(open.needs_overwrite_decision || 0);
      const buttons = h('div', { class: 'row mt2' },
        h('button', { class: 'btn sm', onclick: () => { renderPlan(); if (!pending) commit(); } },
          pending ? '先确认同名文件的处理方式' : '继续该作业'),
        h('button', { class: 'btn sm ghost', onclick: async () => { await doCancel(); } }, '放弃并清理'));
      const tip = h('div', {},
        h('b', {}, `检测到本届次有未完成的导入作业（${open.file_name || ''}，已导入 ${open.progress?.items_settled ?? 0}/${open.progress?.items_total ?? 0} 条）：`),
        h('div', { class: 'sub' }, '包还在服务端暂存里，可以直接接着导入，不需要重新上传。'),
        pending ? h('div', { class: 'sub' }, `这个包里还有 ${pending} 份同名文件没确认处理方式——覆盖不记录历史版本，确认后才开始写入。`) : null,
        buttons);
      return h('div', {}, note(tip));
    } catch { return null; }
  }

  return {
    setFile(file) { st.file = file; st.plan = null; st.jobId = null; st.uploadId = null; st.fileOverwrite = ''; },
    run, commit,
    stop() { st.stop = true; },
    get busy() { return st.running; },
    resumeNotice,
  };
}
