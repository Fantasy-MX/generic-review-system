/**
 * 评审对象导入向导（汇总表 / 材料包 / 分批大包）。
 * 从 projects.js 拆出：三者共用同一套"选文件 → 预览 → 确认 → 刷新列表"骨架，
 * 与评审对象列表/详情的表单没有交集；projects.js 只保留入口按钮与 refresh 回调。
 */
import { api } from '../api.js';
import { h, clear, put, card, table, tag, pill, note, modal, confirmBox, toast, toastOk, toastErr, empty, skeleton, fmtSize } from '../ui.js';
import { MAT_ACTION, overwriteModeLabel, batchLabel, CHANGE_LABEL } from '../domain.js';
import { fetchLimits } from '../upload.js';
import { createBigImportFlow } from '../big-import.js';

/* File 在浏览器里是不可变对象；同时核对对象身份与元数据，既不把同名新文件当成旧预览，
   也不必为大型压缩包额外整包计算指纹。需要跨对象复用同一份预览时仍必须重新校验。 */
const fileIdentity = f => f ? `${f.name}\u0000${f.size}\u0000${f.lastModified}` : '';
const sameFileIdentity = (a, b) => !!a && !!b && fileIdentity(a) === fileIdentity(b);

export function openImportWizard(ctx, after) {
  let file = null, previewed = false, previewFile = null, groupAck = false, groupNeed = false;
  let previewGen = 0, previewBatchId = '';
  const err = h('div', { class: 'err-text' });
  const out = h('div');
  const fileIn = h('input', { type: 'file', accept: '.xlsx,.xls', onchange: e => {
    file = e.target.files[0] || null;
    previewGen += 1;                       // 换文件立即作废旧预览请求与旧响应
    previewFile = null; previewed = false; previewBatchId = ''; groupAck = false; groupNeed = false;
    err.textContent = '';
    clear(out).append(empty('尚未校验', ''));
    runBtn.disabled = !file; okBtn.disabled = true;
  } });
  const buildFd = (dryRun, targetFile = file, batchId = ctx.store.batchId, ack = groupAck) => {
    const fd = new FormData();
    fd.append('batch_id', batchId);
    fd.append('file', targetFile);
    fd.append('dry_run', dryRun ? '1' : '0');
    if (ack) fd.append('group_ack', '1');
    return fd;
  };
  const runBtn = h('button', { class: 'btn', disabled: true }, '① 试运行校验');
  const okBtn = h('button', { class: 'btn primary', disabled: true }, '② 正式导入');
  const close = () => m.close();
  const m = modal({
    title: '导入成果信息汇总表', size: 'wide',
    body: h('div', {},
      h('div', { class: 'row' }, h('label', {}, '汇总表文件（.xlsx）'), fileIn),
      h('div', { class: 'mt4' }, out)),
    footer: h('div', { class: 'row between' }, err, h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: close }, '关闭'), runBtn, okBtn)),
  });

  const previewIsCurrent = (gen, selectedFile, batchId) => gen === previewGen
    && file === selectedFile && sameFileIdentity(file, selectedFile)
    && batchId === ctx.store.batchId && m.el.isConnected;

  const statusCell = s => (s === 'ok' ? pill('可导入', 'ok') : s === 'skipped' ? pill('将跳过', 'warn') : pill('数据有误', 'danger'));
  const issuesCell = list => (list && list.length
    ? h('div', {}, ...list.map(x => h('div', { class: 'sub' }, `· ${x.reason}${x.value ? `（当前 ${x.value}）` : ''}`)))
    : h('span', { class: 'sub' }, '—'));
  const rowTable = rows => table({
    compact: true,
    columns: [
      { title: '行号', width: '62px', mono: true, render: r => r.row_no },
      { title: '原始序号', width: '84px', mono: true, render: r => String((r.data ? r.data.recommend_seq : r.recommend_seq) ?? '—') },
      { title: '评审对象名称', render: r => (r.data ? r.data.title : r.title) || '—' },
      /* 汇总表最后一列「评审组」会在导入的同时建组归组，所以预览里必须把"这条要进哪个组"摊开：
         管理员点正式导入之前就能核对分组对不对，不用导完再去分组页反查 */
      { title: '导入后归入', width: '140px', render: r => {
        const g = (r.data ? r.data.group_name : r.group_name) || '';
        return g ? h('span', { class: 'pill blue' }, g) : h('span', { class: 'sub' }, '未分组');
      } },
      { title: '结果', width: '92px', render: r => statusCell(r.status) },
      { title: '问题与建议', width: '320px', render: r => issuesCell(r.issues) },
    ], rows: rows || [], empty: '没有解析到数据行',
  });

  /** 组名近似只有两条出口：改表，或由管理员显式确认"确实是两个组"（与缺材料、覆盖同名文件同一套 ack 口径） */
  const canCommit = d => !d.needs_group_ack || groupAck;
  const groupAckBox = d => {
    const cb = h('input', { type: 'checkbox', checked: groupAck });
    cb.addEventListener('change', () => {
      groupAck = cb.checked;
      okBtn.disabled = !(d.summary?.valid > 0) || !canCommit(d);
      err.textContent = (d.summary?.valid > 0 && !canCommit(d))
        ? '请先勾选「我确认这些是不同的评审组」，或修正汇总表里的组名' : '';
    });
    return h('div', { class: 'note warn' }, h('label', { class: 'check' }, cb,
      h('span', {}, '我确认这些是不同的评审组（勾上后按表里各自的写法分别建组）')));
  };

  /* 导入自动建组/归组时，本组评审对象数上限按实际条数走（需求方 2026-10-20 定）：
     试运行说"将调到几"、正式导入说"已调到几"，同一份数据、同一个句式，不各写一套话。
     下限只在新建那一行说明：导入建的组下限固定 1 项起，不取本届次下限——
     本届次下限（默认 1、上限默认 50）表达的是"人工建组时希望这组至少评几项"，导入不替管理员决定。 */
  const capNotes = (list, will) => (list || []).map(c => h('li', {}, (will
    ? `导入后「${c.name}」的评审对象数上限将按实际条数调到 ${c.to}（现上限 ${c.from}${c.exists ? '' : '，该组为新建，下限按 1 项起、不取本届次下限'}）`
    : `「${c.name}」的评审对象数上限已按实际条数调到 ${c.to}（原 ${c.from}，本组现 ${c.projects} 项）`)));

  runBtn.onclick = async () => {
    if (!file) { err.textContent = '请先选择文件'; return; }
    const selectedFile = file, batchId = ctx.store.batchId, gen = ++previewGen;
    previewFile = null; previewed = false; previewBatchId = batchId; okBtn.disabled = true;
    err.textContent = ''; runBtn.disabled = true;
    /* 校验一律按"未确认"来出：近似组名的对照与勾选项每次都要重新摆出来，不做记忆式放行 */
    groupAck = false;
    clear(out).append(skeleton(3));
    try {
      const d = await api.form('/api/projects/import/preview', buildFd(true, selectedFile, batchId, false));
      if (!previewIsCurrent(gen, selectedFile, batchId)) return;
      previewed = true; previewFile = selectedFile;
      groupNeed = !!d.needs_group_ack;
      const s = d.summary || {};
      clear(out).append(
        h('div', { class: 'grid c4' },
          h('div', { class: 'stat' }, h('div', { class: 'k' }, '解析行数'), h('div', { class: 'v' }, s.total ?? 0)),
          h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '可导入'), h('div', { class: 'v' }, s.valid ?? 0)),
          h('div', { class: `stat ${s.invalid ? 'danger' : ''}` }, h('div', { class: 'k' }, '有问题'), h('div', { class: 'v' }, s.invalid ?? 0)),
          h('div', { class: 'stat' }, h('div', { class: 'k' }, '识别列数'), h('div', { class: 'v' }, Object.keys(d.header_map || {}).length))));
      put(out,
        /* 组名近似＝整份文件不导（只跳过坏行会把组真的拆成两半），所以把对照摊开在表格上面；
           勾了"确实是两个组"之后同一段改成放行说明，不是一条已经消失的警告 */
        d.needs_group_ack ? note(h('div', {},
          h('b', {}, d.blocked
            ? (d.block_reason || '评审组名与已有评审组高度相似，本次整体拦下')
            : `已按你的确认放行：下面 ${d.near_groups.length} 组近似组名将各自建组，导入后请在「分组与评委」里核对`),
          h('ul', {}, (d.near_groups || []).map(x => h('li', {},
            `第 ${x.rows.join('、')} 行「${x.group_name}」 ↔ ${x.where}「${x.similar_to}」`)))), d.blocked ? 'danger' : 'warn') : null,
        d.needs_group_ack ? groupAckBox(d) : null,
        (d.warnings || []).length ? note(h('ul', {}, ...d.warnings.map(w => h('li', {}, w))), 'warn') : null,
        d.group_caps?.length ? note(h('div', {}, h('b', {}, '本组评审对象数上限随导入实际条数调整'), h('ul', {}, capNotes(d.group_caps, true)))) : null,
        h('div', { class: 'mt4' }, rowTable(d.rows)));
      if (!s.total) err.textContent = '未解析到数据行，请检查表头';
      else if (s.valid && !canCommit(d)) {
        okBtn.disabled = true;
        err.textContent = '评审组名疑似把一个组拆成两个：修正组名后重新校验，或勾选「我确认这些是不同的评审组」';
      } else if (s.valid) okBtn.disabled = false;
      else err.textContent = '没有可导入的行，请修正表格后重新校验';
    } catch (e) {
      if (!previewIsCurrent(gen, selectedFile, batchId)) return;
      clear(out).append(note(`校验失败：${e.message}`, 'danger'));
      err.textContent = e.message;
    } finally { if (gen === previewGen) runBtn.disabled = false; }
  };

  okBtn.onclick = async () => {
    if (!previewed || previewFile !== file || !sameFileIdentity(previewFile, file) || previewBatchId !== ctx.store.batchId) {
      previewed = false; previewFile = null; okBtn.disabled = true;
      err.textContent = '所选文件已变化，请重新完成试运行校验';
      return;
    }
    if (groupNeed && !groupAck) {
      okBtn.disabled = true;
      err.textContent = '评审组名疑似把一个组拆成两个：修正组名后重新校验，或勾选「我确认这些是不同的评审组」';
      return;
    }
    const commitFile = previewFile, commitBatchId = previewBatchId, commitGen = previewGen, commitAck = groupAck;
    if (!await confirmBox({ title: '正式导入', okText: '开始导入',
      message: `将把「${commitFile.name}」中校验通过的评审对象写入本届次，并为每个评审对象建立两份评审材料条目（教学成果奖申报书、教学成果奖申报书附件）。`,
      detail: '导入不覆盖已有评审对象；序号与名称都相同的同一项评审对象会被跳过（不同评审对象可以使用相同序号）' })) return;
    if (!previewIsCurrent(commitGen, commitFile, commitBatchId) || !previewed || previewFile !== commitFile) {
      err.textContent = '所选文件已变化，请重新完成试运行校验'; return;
    }
    okBtn.disabled = true; err.textContent = '';
    clear(out).append(skeleton(3));
    try {
      const d = await api.form('/api/projects/import', buildFd(false, commitFile, commitBatchId, commitAck));
      if (!previewIsCurrent(commitGen, commitFile, commitBatchId)) return;
      previewed = false; previewFile = null; previewBatchId = '';
      clear(out).append(
        h('div', { class: 'grid c4' },
          h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '已导入'), h('div', { class: 'v' }, d.imported ?? 0)),
          h('div', { class: 'stat warn' }, h('div', { class: 'k' }, '已跳过'), h('div', { class: 'v' }, d.skipped ?? 0)),
          h('div', { class: `stat ${d.failed ? 'danger' : ''}` }, h('div', { class: 'k' }, '失败'), h('div', { class: 'v' }, d.failed ?? 0)),
          h('div', { class: 'stat' }, h('div', { class: 'k' }, '文件'), h('div', { class: 'v', style: { fontSize: '15px' } }, d.file || commitFile.name))));
      put(out,
        (d.warnings || []).length ? note(h('ul', {}, ...d.warnings.map(w => h('li', {}, w))), 'warn') : null,
        d.groups_adjusted?.length ? note(h('div', {}, h('b', {}, '本组评审对象数上限已按实际条数调整'), h('ul', {}, capNotes(d.groups_adjusted, false)))) : null,
        h('div', { class: 'mt4' }, rowTable(d.rows)));
      toastOk(`导入完成：新增 ${d.imported ?? 0} 项，跳过 ${d.skipped ?? 0} 项，失败 ${d.failed ?? 0} 项`
        + (d.groups_adjusted?.length ? `，${d.groups_adjusted.map(c => `「${c.name}」上限调到 ${c.to}`).join('、')}` : ''));
      after && after();
    } catch (e) {
      if (!previewIsCurrent(commitGen, commitFile, commitBatchId)) return;
      clear(out).append(note(`导入失败：${e.message}`, 'danger'));
      err.textContent = e.message;
    } finally { okBtn.disabled = !(previewed && previewFile === file); }
  };
}

/* ================= 压缩包批量导入（材料包向导） ================= */
/** 相似度 → 百分比文本 */
function simText(s) { return s === null || s === undefined ? '—' : `${Math.round(s * 100)}%`; }

/**
 * 两份材料的到位情况与"这次要做什么"：已找到（含文件名与大小）/ 缺失 / 无文件夹。
 * slot 是服务端计划给出的该材料处理口径（initial 挂接 / replace 同名覆盖不记历史 /
 * unchanged 内容一致 / kept 评审已开始不碰），界面只照抄，不自己判断阶段。
 */
function fileCell(f, hasFolder, slot) {
  if (!f) return pill(hasFolder ? '缺失' : '无文件夹', hasFolder ? 'danger' : 'grey');
  const act = slot && MAT_ACTION[slot.action];
  return h('div', {},
    h('div', {}, pill('已找到', 'ok'), act ? tag(act[0], act[1]) : null),
    h('div', { class: 'sub', title: f.path }, `${f.name} · ${fmtSize(f.size || 0)}`),
    slot?.current_ver ? h('div', { class: 'sub' }, `库中当前 v${slot.current_ver}`) : null);
}

export function openPackageWizard(ctx, after) {
  let file = null, plan = null, previewFile = null, decision = '';   // decision：'' 未选择 | all 覆盖全部 | none 不覆盖 | ids 逐条勾选
  let allowMissing = false;                       // 是否承认"导入后仍有评审对象缺主材料/附件"
  let groupAck = false;                           // 是否确认"近似组名确实是两个不同的评审组"
  let previewGen = 0, previewBatchId = '';
  const chosen = new Set();                       // ids 模式下勾选的 project_id
  const err = h('div', { class: 'err-text' });
  const stepTip = h('div', { class: 'sub' }, '第 1 步：选择压缩包 → 解析预览');
  const out = h('div');

  const parseBtn = h('button', { class: 'btn', disabled: true }, '① 解析预览');
  const commitBtn = h('button', { class: 'btn primary', disabled: true }, '② 正式导入');

  /** 本行是不是"真的拦住了"：只被近似组名拦住、而管理员已确认是两组的，放行后就不算 */
  function rowBlocked(r) {
    if (r.decision !== 'blocked') return false;
    const byGroup = (r.issues || []).some(x => x.field === 'group_name');
    const byOther = (r.issues || []).some(x => x.field !== 'group_name');
    return byOther || !(byGroup && groupAck);
  }

  /** 已存在项必须显式表态；缺材料的行也必须显式勾选承认，否则"② 正式导入"保持禁用 */
  function syncCommitBtn() {
    if (!plan) { commitBtn.disabled = true; return; }
    /* 组名近似＝整包不执行（只跳坏行会真的把一个组拆成两个）：修正组名，或显式确认是两组 */
    const groupNeed = (plan.summary.near_groups || []).length > 0;
    if (groupNeed && !groupAck) {
      commitBtn.disabled = true;
      stepTip.textContent = '第 2 步：评审组名疑似把一个组拆成两个，修正汇总表组名，或勾选「我确认这些是不同的评审组」';
      return;
    }
    const need = plan.summary.will_overwrite > 0;
    const ready = !need || (decision === 'ids' ? chosen.size > 0 : !!decision);
    const ackNeed = plan.summary.needs_material_ack || 0;
    const acked = !ackNeed || allowMissing;
    commitBtn.disabled = !ready || !acked || plan.rows.every(rowBlocked);
    stepTip.textContent = !plan ? '第 1 步：选择压缩包 → 解析预览'
      : need && !ready
        ? `第 2 步：命中库中已有评审对象 ${plan.summary.will_overwrite} 项，请选择是否覆盖`
        : ackNeed && !acked
          ? `第 2 步：${ackNeed} 行评审对象缺主材料或附件，请勾选承认后再导入`
          : `第 2 步：${decision === 'all' ? '将覆盖已有评审对象' : decision === 'none' ? '已有评审对象将跳过' : decision === 'ids' ? `已勾选覆盖 ${chosen.size} 项` : '仅新增评审对象'}`;
  }

  const fileIn = h('input', {
    type: 'file', accept: '.zip,application/zip',
    onchange: async e => {
      const selectedFile = e.target.files[0] || null;
      file = selectedFile;
      const gen = ++previewGen;
      plan = null; previewFile = null; previewBatchId = ''; decision = ''; groupAck = false; chosen.clear();
      err.textContent = '';
      parseBtn.disabled = !file;
      syncCommitBtn();
      clear(out).append(empty('尚未解析', ''));
      /* 合并导入是"一次请求做完表+材料"，包体受单次上传上限约束；超上限的包必须走分片通道 */
      if (file) {
        try {
          const l = await fetchLimits();
          if (gen !== previewGen || file !== selectedFile || !m.el.isConnected) return;
          if (Number(file.size) > Number(l.singleUploadMaxBytes)) {
            parseBtn.disabled = true;
            clear(out).append(note(h('div', {},
              h('b', {}, `这个包 ${(file.size / 1048576).toFixed(1)} MB，超过合并导入的单次上限 ${(Number(l.singleUploadMaxBytes) / 1048576).toFixed(0)} MB。`),
              h('div', {}, '请分两步导入：先点「① 导入汇总表」把评审对象信息录进来（xlsx 很小，一次请求就完），'
                + '再点「② 导入材料」选择这个 zip——大材料包会自动改用分片上传，支持断点续传、进度显示与分批导入。')), 'warn'));
          }
        } catch { /* 拿不到上限就不拦，交给服务端报错 */ }
      }
    },
  });

  const m = modal({
    title: '导入评审材料包（压缩包批量导入）', size: 'xwide',
    body: h('div', {},
      note(h('div', {},
        h('b', {}, '包结构：'),
        '汇总表 + 评审对象文件夹（内含两份 PDF）')),
      h('div', { class: 'row' }, h('label', {}, '材料包文件（.zip）'), fileIn),
      h('div', { class: 'mt4' }, out)),
    footer: h('div', { class: 'row between' },
      h('div', { class: 'row' }, err, stepTip),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => m.close() }, '关闭'), parseBtn, commitBtn)),
  });

  const previewIsCurrent = (gen, selectedFile, batchId) => gen === previewGen
    && file === selectedFile && sameFileIdentity(file, selectedFile)
    && batchId === ctx.store.batchId && m.el.isConnected;

  /* ---------- 预览面板 ---------- */
  function renderPlan() {
    const s = plan.summary;
    const host = h('div');
    host.append(h('div', { class: 'grid c6' },
      h('div', { class: 'stat' }, h('div', { class: 'k' }, '汇总表行数'), h('div', { class: 'v' }, s.rows_total)),
      h('div', { class: 'stat' }, h('div', { class: 'k' }, '申报书文件夹'), h('div', { class: 'v' }, s.folders_total)),
      h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '将新增'), h('div', { class: 'v' }, s.will_create)),
      h('div', { class: `stat ${s.will_overwrite ? 'warn' : ''}` }, h('div', { class: 'k' }, '库中已存在'), h('div', { class: 'v' }, s.will_overwrite)),
      h('div', { class: `stat ${s.unmatched_folders ? 'danger' : ''}` }, h('div', { class: 'k' }, '未匹配文件夹'), h('div', { class: 'v' }, s.unmatched_folders)),
      h('div', { class: `stat ${s.missing_files ? 'warn' : ''}` }, h('div', { class: 'k' }, '缺文件'), h('div', { class: 'v' }, s.missing_files))));
    /* 组名近似＝整包拦下（只跳坏行会真的把一个组拆成两半）：这件事排在覆盖选择之前说。
       与缺材料一样，给一条显式确认的出口——勾了才放行，且放行后照各自写法分别建组。 */
    if (s.needs_group_ack) {
      const cb = h('input', { type: 'checkbox', checked: groupAck });
      cb.addEventListener('change', () => { groupAck = cb.checked; syncCommitBtn(); });
      host.append(note(h('div', {},
        h('b', {}, s.group_blocked
          ? (s.block_reason || '汇总表内的评审组名与已有评审组高度相似，本次整体拦下')
          : `已按你的确认放行：下面 ${(s.near_groups || []).length} 组近似组名将各自建组，导入后请在「分组与评委」里核对`),
        h('ul', {}, (s.near_groups || []).map(x => h('li', {},
          `第 ${x.rows.join('、')} 行「${x.group_name}」 ↔ ${x.where}「${x.similar_to}」`))),
        h('label', { class: 'check' }, cb, h('span', {}, '我确认这些是不同的评审组（勾上后按表里各自的写法分别建组）'))),
        s.group_blocked ? 'danger' : 'warn'));
    }
    /* 阶段口径由服务端判定，界面只报数：评审未开始的同名文件是"覆盖且不记历史"，
       评审已开始的已有文件是"不碰"，两者后果不同，必须分开放。 */
    host.append(note(h('div', {},
      h('b', {}, `本届次状态：${batchLabel(s.batch_status) || s.batch_status || '—'} · ${s.review_started ? '评审已开始' : '评审未开始'}`),
      h('div', { class: 'sub' }, s.review_started
        ? `已有评审对象的 ${s.will_keep ?? 0} 份同名文件不改动，只补挂缺的那份（换版本请去该评审对象的材料页单份上传新版本，会记历史版本并触发评委重评）`
        : `命中已有评审对象时经你确认后同名覆盖：${s.will_replace ?? 0} 份文件将被就地替换且不记录历史版本`),
      s.will_supplement ? h('div', { class: 'sub' }, `仅补挂缺失材料的评审对象：${s.will_supplement} 项`) : null),
      s.review_started || s.will_replace ? 'warn' : ''));

    if ((plan.warnings || []).length) host.append(note(h('ul', {}, ...plan.warnings.map(w => h('li', {}, w))), 'warn'));

    /* 缺材料必须显式承认：与"命中已有评审对象要选覆盖方式"同一套门禁，
       否则包没配对好也会被静默导入，管理员误以为材料已经入库。 */
    if (s.needs_material_ack > 0) {
      const cb = h('input', { type: 'checkbox', checked: allowMissing });
      cb.addEventListener('change', () => { allowMissing = cb.checked; syncCommitBtn(); });
      host.append(h('div', { class: 'note warn' }, h('label', { class: 'check' }, cb,
        h('span', {}, `${s.needs_material_ack} 行评审对象没有匹配到申报书文件夹、或文件夹内缺主材料/附件。`
          + `勾选后仍会导入这些评审对象，但它们在补齐材料前无法评审（可在「评审对象 → 评审材料」里单独上传）。`))));
    }

    if (s.will_overwrite > 0) {
      const radio = (val, label, tip) => h('label', { class: 'check' },
        h('input', { type: 'radio', name: 'pkg-overwrite', value: val, checked: decision === val,
          onchange: () => { decision = val; if (val !== 'ids') chosen.clear(); renderPlan(); } }),
        h('span', {}, label), tip ? h('span', { class: 'sub' }, tip) : null);
      host.append(card(null, h('div', { class: 'col' },
        h('div', { class: 'row' },
          h('b', {}, '库中已有评审对象的处理：'),
          radio('all', '覆盖全部', `${s.will_overwrite} 项`),
          radio('none', '不覆盖（跳过）', '保留库中现状'),
          radio('ids', '逐条勾选', '')),
        /* 覆盖的两种后果按阶段分开说：评审未开始是"就地替换、不留历史"，
           评审已开始的行根本不在这里出现（它们走"仅补挂缺失材料"）。 */
        h('div', { class: 'sub' }, s.review_started
          ? '评审已开始的评审对象只补挂缺失的材料，评审对象信息与已有文件一律不改动。'
          : `覆盖 = 改写汇总表信息 + 同名替换主材料/附件当前文件（${s.will_replace ?? 0} 份）：不记录历史版本、不触发评委重评，覆盖后旧文件不再保留。`),
        s.will_keep ? h('div', { class: 'sub' }, `另有 ${s.will_keep} 份文件因评审已开始而保持原样。`) : null), { tight: true }));
    }

    host.append(table({
      className: 'compact',
      columns: [
        { title: '行号', width: '56px', mono: true, render: r => r.row_no },
        { title: '原始序号', width: '84px', mono: true, render: r => (r.recommend_seq ?? '—') },
        { title: '评审对象名称', width: '220px', render: r => h('div', {}, h('b', {}, r.title || '—'),
          r.group_name ? h('div', { class: 'sub' }, `评审组：${r.group_name}`) : null) },
        { title: '推荐单位', width: '170px', render: r => r.recommend_unit || '—' },
        { title: '第一完成人', width: '90px', render: r => r.first_member_name || '—' },
        { title: '匹配到的文件夹', width: '210px', render: r => (r.matched_folder
          ? h('div', {}, h('div', {}, r.matched_folder.name),
            h('div', { class: 'sub' }, `${simText(r.matched_folder.similarity)} · ${r.matched_folder.how || ''}`))
          : pill('未匹配', 'danger')) },
        { title: '主材料', width: '190px', render: r => fileCell(r.files.application, !!r.matched_folder, r.material_state?.application) },
        { title: '附件', width: '190px', render: r => fileCell(r.files.annex, !!r.matched_folder, r.material_state?.annex) },
        { title: '库中已存在', width: '190px', render: r => (r.existing
          ? h('div', {}, r.review_started ? tag('仅补挂缺失材料', 'grey') : tag('将覆盖确认', 'warn'),
            h('div', { class: 'sub' }, `${r.existing.title}（${r.existing.how}）`),
            r.review_started ? h('div', { class: 'sub' }, '评审已开始：评审对象信息与已有文件都不改动') : null,
            s.will_overwrite > 0 && decision === 'ids' && !r.blocked && !r.review_started
              ? h('label', { class: 'check', style: { marginTop: '4px' } },
                h('input', { type: 'checkbox', checked: chosen.has(r.existing.project_id),
                  onclick: e => { e.stopPropagation(); e.target.checked ? chosen.add(r.existing.project_id) : chosen.delete(r.existing.project_id); syncCommitBtn(); } }),
                '覆盖这一项')
              : null)
          : pill('新评审对象', 'ok')) },
        { title: '问题', width: '240px', render: r => (r.issues && r.issues.length
          ? h('div', {}, ...r.issues.map(x => h('div', { class: 'sub' }, `· ${x.reason}`)))
          : h('span', { class: 'sub' }, '—')) },
      ],
      rows: plan.rows,
      empty: '汇总表没有数据行',
    }));

    const un = (plan.folders || []).filter(f => !f.matched && f.unmatched_reason);
    if (un.length) {
      host.append(h('h4', { style: { margin: '14px 0 6px' } }, `未匹配的文件夹（${un.length} 个，本次不会导入其材料）`),
        table({ compact: true, columns: [
          { title: '文件夹', width: '260px', render: f => f.name },
          { title: '包内路径', render: f => h('span', { class: 'sub' }, f.path) },
          { title: '内含文件', width: '170px', render: f => `${f.file_count} 个文件` },
          { title: '原因', width: '300px', render: f => f.unmatched_reason },
        ], rows: un }));
    }
    if ((plan.missing_files || []).length) {
      host.append(h('h4', { style: { margin: '14px 0 6px' } }, `缺少的材料文件（${plan.missing_files.length} 份）`),
        table({ compact: true, columns: [
          { title: '原始序号', width: '84px', mono: true, render: x => (x.recommend_seq ?? '—') },
          { title: '评审对象名称', render: x => x.title },
          { title: '文件夹', width: '240px', render: x => x.folder },
          { title: '缺少', width: '200px', render: x => tag(x.kind_name, 'warn') },
        ], rows: plan.missing_files }));
    }
    syncCommitBtn();
    clear(out).append(host);
  }

  /* ---------- 导入结果 ---------- */
  function renderResult(d) {
    const ACT = { created: ['已新增', 'ok'], overwritten: ['已覆盖', 'warn'], supplemented: ['仅补挂材料', 'grey'],
      skipped: ['已跳过', 'grey'], failed: ['失败', 'danger'] };
    /* 每份材料的落库口径由服务端 status 给出：ok 追加版本 / replaced 同名覆盖不记历史 /
       kept 评审已开始不碰 / unchanged 内容一致 / pending 待补传 */
    const MAT_ST = { ok: ['新版本', 'ok'], replaced: ['已覆盖（不记历史）', 'warn'], kept: ['未改动', 'grey'],
      unchanged: ['内容一致', 'grey'], pending: ['待补传', 'danger'], failed: ['失败', 'danger'], skipped_info: ['未处理', 'grey'] };
    clear(out).append(
      h('div', { class: 'grid c6' },
        h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '新增评审对象'), h('div', { class: 'v' }, d.created ?? 0)),
        h('div', { class: 'stat warn' }, h('div', { class: 'k' }, '覆盖评审对象'), h('div', { class: 'v' }, d.overwritten ?? 0)),
        h('div', { class: `stat ${d.replaced ? 'warn' : ''}` }, h('div', { class: 'k' }, '同名覆盖文件'), h('div', { class: 'v' }, d.replaced ?? 0)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '未改动文件'), h('div', { class: 'v' }, d.kept ?? 0)),
        h('div', { class: `stat ${d.failed ? 'danger' : ''}` }, h('div', { class: 'k' }, '失败'), h('div', { class: 'v' }, d.failed ?? 0)),
        h('div', { class: `stat ${d.recheck ? 'danger' : ''}` }, h('div', { class: 'k' }, '触发重评'), h('div', { class: 'v' }, d.recheck ?? 0))));
    put(out,
      d.stats?.supplemented_rows ? h('div', { class: 'sub mb2' }, `另有 ${d.stats.supplemented_rows} 项评审对象只补挂了缺失材料，评审对象信息与已有文件均未改动。`) : null,
      (d.warnings || []).length ? note(h('ul', {}, ...d.warnings.map(w => h('li', {}, w))), 'warn') : null,
      h('div', { class: 'mt4' }, table({
        className: 'compact',
        columns: [
          { title: '原始序号', width: '84px', mono: true, render: r => (r.recommend_seq ?? '—') },
          { title: '评审对象名称', width: '220px', render: r => r.title || '—' },
          { title: '结果', width: '96px', render: r => tag((ACT[r.action] || [r.action, 'grey'])[0], (ACT[r.action] || [r.action, 'grey'])[1]) },
          { title: '匹配文件夹', width: '200px', render: r => (r.folder ? `${r.folder}（${simText(r.similarity)}）` : '—') },
          { title: '材料', width: '260px', render: r => (r.materials || []).length
            ? h('div', {}, ...r.materials.map(x => h('div', { class: 'sub' },
                `${x.name}：${x.ver_no ? `v${x.ver_no}${x.change_type ? `（${CHANGE_LABEL[x.change_type] || x.change_type}）` : ''}` : '—'}`,
                ' ', x.status && x.status !== 'ok' ? tag((MAT_ST[x.status] || [x.status, 'grey'])[0], (MAT_ST[x.status] || [x.status, 'grey'])[1]) : null,
                x.reason ? ` ${x.reason}` : '')))
            : h('span', { class: 'sub' }, '—') },
          { title: '说明', render: r => {
            const rc = (r.materials || []).reduce((n, x) => n + (x.recheck || 0), 0);
            return h('div', {}, r.reason || '—', rc ? h('div', {}, tag(`已触发 ${rc} 位专家重评`, 'danger')) : null);
          } },
        ], rows: d.rows || [], empty: '没有导入记录',
      })));
  }

  function buildFd(targetFile = file, batchId = ctx.store.batchId) {
    const fd = new FormData();
    fd.append('batch_id', batchId);
    fd.append('file', targetFile);             // 与预览同一个 File 对象，服务端重算匹配，前端不存 plan id
    fd.append('overwrite', decision === 'ids' ? [...chosen].join(',') : decision || 'none');
    if (allowMissing) fd.append('allow_missing_materials', '1');
    if (groupAck) fd.append('group_ack', '1');
    return fd;
  }

  parseBtn.onclick = async () => {
    if (!file) { err.textContent = '请先选择 .zip 材料包'; return; }
    const selectedFile = file, batchId = ctx.store.batchId, gen = ++previewGen;
    plan = null; previewFile = null; previewBatchId = batchId;
    err.textContent = ''; parseBtn.disabled = true;
    /* 预览一律按"未确认"来出：这样近似组名的红条与勾选项每次解析都会重新摆出来，
       不会出现"上次勾过、这次直接放行"的记忆式放行 */
    groupAck = false;
    clear(out).append(skeleton(3));
    try {
      const result = await api.form('/api/projects/import-package/preview', buildFd(selectedFile, batchId));
      if (!previewIsCurrent(gen, selectedFile, batchId)) return;
      plan = result; previewFile = selectedFile;
      decision = plan.summary.will_overwrite > 0 ? '' : 'none';
      allowMissing = false;
      chosen.clear();
      renderPlan();
      if (!plan.summary.folders_total) toast('压缩包内没有申报书文件夹，本次只导入汇总表数据', 'warn', 5200);
    } catch (e) {
      if (!previewIsCurrent(gen, selectedFile, batchId)) return;
      plan = null; syncCommitBtn();
      clear(out).append(note(`解析失败：${e.message}`, 'danger'));
      err.textContent = e.message;
      toastErr(e.message);
    } finally { if (gen === previewGen) parseBtn.disabled = !file; }
  };

  commitBtn.onclick = async () => {
    if (!plan || previewFile !== file || !sameFileIdentity(previewFile, file) || previewBatchId !== ctx.store.batchId) {
      plan = null; previewFile = null; commitBtn.disabled = true;
      err.textContent = '所选文件已变化，请重新完成解析预览'; return;
    }
    if (plan.summary.will_overwrite > 0 && !decision) { err.textContent = '命中库中已有评审对象，请先选择是否覆盖'; return; }
    if ((plan.summary.needs_material_ack || 0) > 0 && !allowMissing) { err.textContent = '有评审对象缺主材料或附件，请先勾选承认再导入'; return; }
    if ((plan.summary.near_groups || []).length > 0 && !groupAck) {
      err.textContent = '评审组名疑似把一个组拆成两个：修正汇总表组名，或勾选「我确认这些是不同的评审组」';
      return;
    }
    const ovText = decision === 'all' ? '将覆盖全部命中的已有评审对象'
      : decision === 'ids' ? `将覆盖勾选的 ${chosen.size} 项已有评审对象`
        : '已有评审对象一律跳过，只新增缺失的评审对象';
    const missText = plan.summary.needs_material_ack ? `，其中 ${plan.summary.needs_material_ack} 项暂无材料待补传` : '';
    /* 覆盖之后能不能回退，取决于本届次评审是否已开始：这句必须在点"开始导入"的弹层里说清，
       不能只在预览页写一遍就被确认框盖过去。 */
    const detail = plan.summary.review_started
      ? '评审已开始：已有评审对象的结构化信息与已有材料文件都不改动，只把缺的那份材料挂上；未匹配到的文件夹不入库。'
      : `覆盖会改写评审对象的结构化信息，并同名替换主材料/附件的当前文件（${plan.summary.will_replace ?? 0} 份）——不记录历史版本、不触发评委重评，覆盖后旧文件不可回看。${plan.summary.will_keep ? `评审已开始的评审对象另有 ${plan.summary.will_keep} 份文件保持原样。` : ''}`;
    const commitFile = previewFile, commitPlan = plan, commitBatchId = previewBatchId, commitGen = previewGen;
    if (!await confirmBox({ title: '正式导入材料包', danger: !plan.summary.review_started && decision !== 'none' && decision !== '',
      okText: '开始导入', message: `将导入 ${plan.summary.rows_total} 行评审对象：新增 ${plan.summary.will_create} 项，${ovText}${missText}。`,
      detail })) return;
    if (!previewIsCurrent(commitGen, commitFile, commitBatchId) || plan !== commitPlan || previewFile !== commitFile) {
      err.textContent = '所选文件已变化，请重新完成解析预览'; return;
    }

    commitBtn.disabled = true; err.textContent = '';
    clear(out).append(skeleton(3));
    try {
      const d = await api.form('/api/projects/import-package/commit', buildFd(commitFile, commitBatchId));
      if (!previewIsCurrent(commitGen, commitFile, commitBatchId)) return;
      renderResult(d);
      // 导入成功后作废本次计划：避免连点重复追加材料版本，需再导必须重新解析预览
      plan = null; previewFile = null; previewBatchId = ''; decision = ''; groupAck = false; chosen.clear();
      commitBtn.disabled = true;
      stepTip.textContent = '导入完成';
      toastOk(`导入完成：新增 ${d.created ?? 0}、覆盖 ${d.overwritten ?? 0}、跳过 ${d.skipped ?? 0}、失败 ${d.failed ?? 0}，材料新版本 ${d.versions ?? 0} 个`
        + (d.groups_adjusted?.length ? `，${d.groups_adjusted.map(c => `「${c.name}」上限调到 ${c.to}`).join('、')}` : ''));
      after && after();
    } catch (e) {
      if (!previewIsCurrent(commitGen, commitFile, commitBatchId)) return;
      clear(out).append(note(`导入失败：${e.message}`, 'danger'));
      err.textContent = e.message;
      toastErr(e.message);
      syncCommitBtn();
    }
  };
}

/* ================= 只导材料（材料分批到位，可反复上传） ================= */
/* 每份材料"将执行什么"的措辞取自 domain 的 MAT_ACTION */

export function openMaterialsWizard(ctx, after) {
  let file = null, plan = null, previewFile = null;
  let fileDecision = '';                          // 包内同名文件的处理方式：'' 未表态 | all 覆盖 | none 保留当前版
  let limits = null, big = false, flow = null;          // big=走分片续传通道（大包）；小包仍用原来的单次请求
  let previewGen = 0, previewBatchId = '';
  const err = h('div', { class: 'err-text' });
  const stepTip = h('div', { class: 'sub' }, '第 1 步：选择压缩包 → 解析挂接结果');
  const out = h('div');
  const parseBtn = h('button', { class: 'btn', disabled: true }, '① 解析预览');
  const commitBtn = h('button', { class: 'btn primary', disabled: true }, '② 正式导入');
  const stopBtn = h('button', { class: 'btn ghost', disabled: true }, '中止');

  const fileIn = h('input', { type: 'file', accept: '.zip,application/zip', onchange: async e => {
    const selectedFile = e.target.files[0] || null, gen = ++previewGen;
    file = selectedFile; plan = null; previewFile = null; previewBatchId = ''; fileDecision = ''; err.textContent = '';
    if (file && !limits) { try { limits = await fetchLimits(); } catch { limits = null; } }
    if (gen !== previewGen || file !== selectedFile || !m.el.isConnected) return;
    big = !!(file && limits && Number(file.size) > Number(limits.singleUploadMaxBytes));
    if (big) {
      flow = createBigImportFlow({
        ctx, out, err, stepTip, after,
        onState: s => {
          if (gen !== previewGen) return;
          if (s.busy !== undefined) { stopBtn.disabled = !s.busy; parseBtn.disabled = true; commitBtn.disabled = true; }
          if (s.canCommit !== undefined) commitBtn.disabled = !s.canCommit;
          if (s.canRun !== undefined) parseBtn.disabled = !(s.canRun && file);
          if (s.commitLabel) commitBtn.textContent = s.commitLabel;
        },
      });
      flow.setFile(selectedFile);
      parseBtn.textContent = '① 上传并解析';
      commitBtn.textContent = '② 确认并分批导入';
      stepTip.textContent = `已选 ${(selectedFile.size / 1048576).toFixed(1)} MB：超过单次上传上限 ${(Number(limits.singleUploadMaxBytes) / 1048576).toFixed(0)} MB，走分片续传通道`;
      clear(out);
      const notice = await flow.resumeNotice();
      if (gen !== previewGen || file !== selectedFile || !m.el.isConnected) return;
      clear(out).append(notice || empty('尚未上传', '点「① 上传并解析」开始'));
    } else {
      flow = null;
      parseBtn.textContent = '① 解析预览';
      commitBtn.textContent = '② 正式导入';
      stepTip.textContent = '第 1 步：选择压缩包 → 解析挂接结果';
      clear(out).append(empty('尚未解析', ''));
    }
    parseBtn.disabled = !file; commitBtn.disabled = true;
  } });

  const m = modal({
    title: '导入评审材料（zip，可分批多次导入）', size: 'xwide',
    body: h('div', {},
      note(h('div', {},
        h('b', {}, '包结构：'), '每个评审对象一个文件夹，命名「推荐单位-第一完成人姓名」，内含主材料与附件两份 PDF。',
        h('div', { class: 'sub' }, '材料陆续到齐可分多个压缩包反复导入；内容与库里当前版一致的文件不会重复建版本。' +
          '评审未开始的评审对象，同名文件经确认后直接替换当前版且不记录历史版本；评审已开始的评审对象只补挂缺失的材料，已有文件不改动。' +
          '上百个项目、总大小几 GB 的包会自动改用分片上传：断网后续传、边传边看进度、导入按批推进可随时中止。'))),
      h('div', { class: 'row' }, h('label', {}, '材料包文件（.zip）'), fileIn),
      h('div', { class: 'mt4' }, out)),
    footer: h('div', { class: 'row between' },
      h('div', { class: 'row' }, err, stepTip),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { if (flow) flow.stop(); m.close(); } }, '关闭'),
        stopBtn, parseBtn, commitBtn)),
  });

  const previewIsCurrent = (gen, selectedFile, batchId) => gen === previewGen
    && file === selectedFile && sameFileIdentity(file, selectedFile)
    && batchId === ctx.store.batchId && m.el.isConnected;

  stopBtn.onclick = () => {
    if (!flow) return;
    flow.stop();
    err.textContent = '正在中止…已完成的分片与已入库的材料都保留有效';
  };

  const matCell = x => {
    const [label, cls] = MAT_ACTION[x.action] || (x.current_ver ? ['已有当前版', 'grey'] : ['未找到，待补传', 'danger']);
    return h('div', {}, tag(label, cls),
      h('div', { class: 'sub', title: x.file || '' }, x.file
        ? `${x.file}${x.size ? ` · ${fmtSize(x.size)}` : ''}${x.current_ver ? `（库中 v${x.current_ver}）` : ''}`
        : '本包内没有该文件'));
  };

  function renderPlan() {
    const s = plan.summary;
    const host = h('div');
    host.append(h('div', { class: 'grid c6' },
      h('div', { class: 'stat' }, h('div', { class: 'k' }, '评审对象'), h('div', { class: 'v' }, s.projects_total)),
      h('div', { class: 'stat' }, h('div', { class: 'k' }, '包内文件夹'), h('div', { class: 'v' }, s.folders_total)),
      h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '匹配上项目'), h('div', { class: 'v' }, s.folders_matched)),
      h('div', { class: `stat ${s.unmatched_folders ? 'danger' : ''}` }, h('div', { class: 'k' }, '未找到对应项目'), h('div', { class: 'v' }, s.unmatched_folders)),
      h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '将挂接材料'), h('div', { class: 'v' }, s.will_attach)),
      h('div', { class: `stat ${s.projects_without_material ? 'warn' : ''}` }, h('div', { class: 'k' }, '本包未含材料'), h('div', { class: 'v' }, s.projects_without_material))));

    /* 阶段口径由服务端判定，界面照抄：评审未开始的同名文件是"覆盖且不记历史"（要显式表态），
       评审已开始的已有文件是"不碰"（改了也不会出现在这一批里）。 */
    if (s.will_replace || s.will_keep || s.review_started) {
      host.append(note(h('div', {},
        h('b', {}, `本届次状态：${batchLabel(s.batch_status) || s.batch_status || '—'} · ${s.review_started ? '评审已开始' : '评审未开始'}`),
        h('div', { class: 'sub' }, s.review_started
          ? `评审已开始的评审对象：包内 ${s.will_keep ?? 0} 份同名文件不改动，只补挂缺的那份材料。需要更换已有文件请到该评审对象的「评审材料」里单份上传新版本（记历史版本并触发评委重评）。`
          : `评审未开始：包内 ${s.will_replace ?? 0} 份文件与库中当前版内容不同（涉及 ${s.replace_projects ?? 0} 项评审对象），覆盖后不记录历史版本——请先选处理方式。`),
      ), 'warn'));
    }
    if (s.will_replace > 0) {
      const radio = (val, text) => h('label', { class: 'check' },
        h('input', { type: 'radio', name: 'mat-file-overwrite', value: val, checked: fileDecision === val,
          onchange: () => { fileDecision = val; syncGate(); } }),
        h('span', {}, overwriteModeLabel(val)), h('span', { class: 'sub' }, text));
      /* 括号里的补充只说"包内这一版会怎样"，不复述字典文案（两处同义反复会把真正要看的那句淹没） */
      host.append(card(null, h('div', { class: 'row' },
        h('b', {}, '包内同名文件的处理：'),
        radio('all', `库里这 ${s.will_replace} 份换成包内这一版，旧文件不再保留`),
        radio('none', '已有文件不写入，只挂库里缺的那份')), { tight: true }));
    }

    if ((plan.warnings || []).length) host.append(note(h('ul', {}, ...plan.warnings.map(w => h('li', {}, w))), 'warn'));
    if (s.would_recheck) host.append(note(`${s.would_recheck} 项评审对象已在评审中或已完成，新增材料版本会把已提交评分的专家转为需重评。`, 'warn'));

    host.append(h('div', { class: 'mt4' }, table({
      className: 'compact',
      columns: [
        { title: '原始序号', width: '84px', mono: true, render: r => r.recommend_seq ?? '—' },
        { title: '评审对象名称', width: '240px', render: r => h('div', {}, h('b', {}, r.title || '—'),
          h('div', { class: 'sub' }, `${r.recommend_unit || '未填推荐单位'} / ${r.first_member_name || '未填第一完成人'}`)) },
        { title: '匹配到的文件夹', width: '220px', render: r => (r.matched_folder
          ? h('div', {}, h('div', {}, r.matched_folder.name),
            h('div', { class: 'sub' }, `${simText(r.matched_folder.similarity)} · ${r.matched_folder.how || ''}`))
          : pill('本包没有对应文件夹', 'grey')) },
        { title: '主材料', width: '190px', render: r => matCell(r.materials.find(x => x.kind === 'application') || {}) },
        { title: '附件', width: '190px', render: r => matCell(r.materials.find(x => x.kind === 'annex') || {}) },
        { title: '提示', width: '260px', render: r => (r.issues || []).length
          ? h('div', {}, ...r.issues.map(x => h('div', { class: 'sub' }, `· ${x.reason}`)))
          : h('span', { class: 'sub' }, '—') },
      ],
      rows: plan.rows, empty: '本届次还没有评审对象',
    })));

    const un = plan.unmatched_folders || [];
    if (un.length) {
      host.append(h('h4', { style: { margin: '16px 0 6px' } },
        `未找到对应项目的材料（${un.length} 个文件夹，本次不会入库，需补录项目或更正命名）`),
        table({ compact: true, columns: [
          { title: '文件夹', width: '280px', render: f => h('b', {}, f.name) },
          { title: '包内路径', render: f => h('span', { class: 'sub' }, f.path) },
          { title: '内含文件', width: '90px', align: 'right', mono: true, render: f => `${f.file_count} 个` },
          { title: '主材料/附件', width: '140px', render: f => `${f.has_application ? '有主材料' : '缺主材料'} · ${f.has_annex ? '有附件' : '缺附件'}` },
          { title: '原因与建议', width: '320px', render: f => h('span', { class: 'err-text' }, f.unmatched_reason || '未匹配') },
        ], rows: un }));
    }
    syncGate();
    clear(out).append(host);
  }

  /**
   * 「② 正式导入」的放行条件：有新材料可挂，且包内同名文件已表态。
   * 表态是硬闸——覆盖不记录历史版本，没选就不许点（服务端同样只认显式的 file_overwrite）。
   */
  function syncGate() {
    const s = plan?.summary || {};
    if (s.frozen) {
      commitBtn.disabled = true;
      stepTip.textContent = '本届次评分汇总已锁定：先在「评分汇总」解锁重算后才能导入材料（锁定期间不允许改动材料）';
      return;
    }
    const needDecision = (s.will_replace || 0) > 0 && !fileDecision;
    commitBtn.disabled = !(s.will_attach > 0) || needDecision;
    stepTip.textContent = !(s.will_attach > 0)
      ? '本包没有需要挂接的新材料（要么内容一致，要么没匹配上项目）'
      : needDecision
        ? `第 2 步：${s.will_replace} 份同名文件要先确认处理方式（覆盖不记录历史版本）`
        : `第 2 步：确认后将挂接 ${s.will_attach} 项评审对象的材料${s.will_replace ? `，其中 ${s.will_replace} 份同名文件按所选方式处理` : ''}`;
  }

  function renderResult(d) {
    const ACT = { attached: ['已挂接', 'ok'], unchanged: ['无变化', 'grey'], kept: ['未改动', 'grey'],
      needs_confirm: ['待确认覆盖', 'warn'], skipped: ['本包无材料', 'sub'], failed: ['失败', 'danger'] };
    const MAT_ST = { ok: ['新版本', 'ok'], replaced: ['已覆盖（不记历史）', 'warn'], kept: ['未改动', 'grey'],
      unchanged: ['内容一致', 'grey'], needs_confirm: ['待确认覆盖', 'warn'], failed: ['失败', 'danger'], pending: ['待补传', 'danger'] };
    clear(out).append(
      h('div', { class: 'grid c6' },
        h('div', { class: 'stat ok' }, h('div', { class: 'k' }, '挂接评审对象'), h('div', { class: 'v' }, d.attached ?? 0)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '材料新版本'), h('div', { class: 'v' }, d.versions ?? 0)),
        h('div', { class: `stat ${d.replaced ? 'warn' : ''}` }, h('div', { class: 'k' }, '同名覆盖'), h('div', { class: 'v' }, d.replaced ?? 0)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '未改动文件'), h('div', { class: 'v' }, d.kept ?? 0)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '内容一致'), h('div', { class: 'v' }, d.unchanged ?? 0)),
        h('div', { class: `stat ${d.failed ? 'danger' : ''}` }, h('div', { class: 'k' }, '失败'), h('div', { class: 'v' }, d.failed ?? 0))));
    /* 没表态的同名文件一份也没写：这一步必须显眼，否则管理员以为整个包都进去了 */
    put(out,
      d.material_failed ? note(`${d.material_failed} 份材料在包内读取失败（该行仍可能显示已挂接，请按行内「失败」逐份重导）`, 'warn') : null,
      (d.needs_confirm || []).length ? note(h('div', {},
        h('b', {}, `${d.needs_confirm.length} 份同名文件未写入（等你确认覆盖方式）：`),
        h('div', { class: 'sub' }, d.needs_confirm.map(x => `${x.recommend_seq ?? '—'} ${x.title} · ${x.kind_name}`).join('；')),
        h('div', { class: 'sub' }, '库中当前版原样保留。确认可覆盖后，选「全部覆盖」再导同一个包即可。'),
      ), 'warn') : null,
      (d.unmatched_folders || []).length
        ? note(h('div', {}, h('b', {}, `仍有 ${d.unmatched_folders.length} 个文件夹没找到对应项目：`),
          d.unmatched_folders.map(f => f.name).join('、'),
          h('div', { class: 'sub' }, '这些材料未入库——请确认对应评审对象是否已在汇总表里，或按「推荐单位-第一完成人姓名」重命名文件夹后再导一次。'),
        ), 'warn')
        : null,
      h('div', { class: 'mt4' }, table({
        className: 'compact',
        columns: [
          { title: '原始序号', width: '84px', mono: true, render: r => r.recommend_seq ?? '—' },
          { title: '评审对象名称', width: '240px', render: r => r.title || '—' },
          { title: '结果', width: '110px', render: r => tag((ACT[r.action] || [r.action, 'grey'])[0], (ACT[r.action] || [r.action, 'grey'])[1]) },
          { title: '匹配文件夹', width: '200px', render: r => (r.folder ? `${r.folder}（${simText(r.similarity)}）` : '—') },
          { title: '材料', width: '280px', render: r => (r.materials || []).length
            ? h('div', {}, ...r.materials.map(x => h('div', { class: 'sub' },
              `${x.name}：${x.ver_no ? `v${x.ver_no}${x.change_type ? `（${CHANGE_LABEL[x.change_type] || x.change_type}）` : ''}` : '—'}`,
              ' ', x.status && x.status !== 'ok' ? tag((MAT_ST[x.status] || [x.status, 'grey'])[0], (MAT_ST[x.status] || [x.status, 'grey'])[1]) : null,
              x.reason ? ` ${x.reason}` : '')))
            : h('span', { class: 'sub' }, '—') },
          { title: '说明', render: r => {
            const rc = (r.materials || []).reduce((n, x) => n + (x.recheck || 0), 0);
            return h('div', {}, r.reason || '—', rc ? h('div', {}, tag(`已触发 ${rc} 位专家重评`, 'danger')) : null);
          } },
        ], rows: d.rows || [], empty: '没有导入记录',
      })));
  }

  const buildFd = (targetFile = file, batchId = ctx.store.batchId) => {
    const fd = new FormData();
    fd.append('batch_id', batchId);
    fd.append('file', targetFile);
    if (fileDecision) fd.append('file_overwrite', fileDecision);
    return fd;
  };

  parseBtn.onclick = async () => {
    if (!file) { err.textContent = '请先选择 .zip 材料包'; return; }
    if (big && flow) { await flow.run(); return; }
    const selectedFile = file, batchId = ctx.store.batchId, gen = ++previewGen;
    plan = null; previewFile = null; previewBatchId = batchId;
    err.textContent = ''; parseBtn.disabled = true; stopBtn.disabled = true;
    clear(out).append(skeleton(3));
    try {
      const result = await api.form('/api/projects/import-materials/preview', buildFd(selectedFile, batchId));
      if (!previewIsCurrent(gen, selectedFile, batchId)) return;
      plan = result; previewFile = selectedFile;
      renderPlan();
      if (!plan.summary.will_attach) toast('本包没有需要挂接的新材料', 'warn', 5200);
    } catch (e) {
      if (!previewIsCurrent(gen, selectedFile, batchId)) return;
      plan = null; commitBtn.disabled = true;
      clear(out).append(note(`解析失败：${e.message}`, 'danger'));
      err.textContent = e.message;
      toastErr(e.message);
    } finally { if (gen === previewGen) { parseBtn.disabled = !file; stopBtn.disabled = true; } }
  };

  commitBtn.onclick = async () => {
    if (big && flow) { await flow.commit(); return; }
    if (!plan || previewFile !== file || !sameFileIdentity(previewFile, file) || previewBatchId !== ctx.store.batchId) {
      plan = null; previewFile = null; commitBtn.disabled = true;
      err.textContent = '所选文件已变化，请重新完成解析预览'; return;
    }
    const s = plan.summary;
    if ((s.will_replace || 0) > 0 && !fileDecision) {
      err.textContent = `包内有 ${s.will_replace} 份同名文件，请先确认处理方式（覆盖不记录历史版本）`;
      return;
    }
    const repText = fileDecision === 'all'
      ? `；${s.will_replace} 份同名文件将替换库中当前版且不记录历史版本（覆盖后旧文件不可回看）`
      : (s.will_replace || 0) > 0 ? `；${s.will_replace} 份同名文件保持库中现状不写入` : '';
    const commitFile = previewFile, commitPlan = plan, commitBatchId = previewBatchId, commitGen = previewGen;
    if (!await confirmBox({ title: '正式导入材料', okText: '开始导入', danger: fileDecision === 'all',
      message: `将为 ${s.will_attach} 项评审对象挂接材料；本包内 ${s.unmatched_folders} 个文件夹没有对应项目，不会入库${repText}。`,
      detail: s.review_started
        ? '评审已开始的评审对象只补挂缺失的材料：已有文件与评审对象信息一律不改动。内容有变化的新材料会追加版本并判为实质修改（已提交评分的专家转为需重评）。'
        : `未开始的评审对象：内容一致不新建版本；有变化的新材料按你刚才的选择处理——追加版本会判为实质修改并触发评委重评，同名覆盖则不记录历史版本。${s.will_keep ? `评审已开始的评审对象另有 ${s.will_keep} 份文件保持原样。` : ''}` })) return;
    if (!previewIsCurrent(commitGen, commitFile, commitBatchId) || plan !== commitPlan || previewFile !== commitFile) {
      err.textContent = '所选文件已变化，请重新完成解析预览'; return;
    }
    commitBtn.disabled = true; err.textContent = '';
    clear(out).append(skeleton(3));
    try {
      const d = await api.form('/api/projects/import-materials/commit', buildFd(commitFile, commitBatchId));
      if (!previewIsCurrent(commitGen, commitFile, commitBatchId)) return;
      renderResult(d);
      plan = null; previewFile = null; previewBatchId = ''; fileDecision = ''; commitBtn.disabled = true;
      stepTip.textContent = '导入完成';
      toastOk(`材料导入完成：挂接 ${d.attached ?? 0} 项，新增版本 ${d.versions ?? 0} 个${d.replaced ? `，同名覆盖 ${d.replaced} 份` : ''}${d.kept ? `，未改动 ${d.kept} 份` : ''}，未匹配文件夹 ${d.unmatched_folders?.length ?? 0} 个`);
      after && after();
    } catch (e) {
      if (!previewIsCurrent(commitGen, commitFile, commitBatchId)) return;
      clear(out).append(note(`导入失败：${e.message}`, 'danger'));
      err.textContent = e.message;
      toastErr(e.message);
      syncGate();
    }
  };

}

