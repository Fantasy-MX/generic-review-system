/**
 * 备份与恢复（管理员）。
 *
 * 界面只做三件事：把"现在能不能自动回退"说清楚、让手动备份/校验/删除一步点到位、
 * 把回退做成"先看影响面 → 再确认 → 才执行"的三步。
 * 数值（保留份数、每日时刻）与状态文案都来自服务端，界面不抄第二份。
 */
import { api, rid } from '../api.js';
import {
  h, put, clear, card, note, pill, tag, table, stat, modal, formModal, confirmBox,
  toastOk, toastErr, fmtDT, fmtSize, fmtN, skeleton,
} from '../ui.js';
import { backupKindLabel, backupScopeLabel, backupStatusLabel, backupVerifyLabel, restoreStatusLabel, adminOnlyDenial } from '../domain.js';

export const title = '备份与恢复';

const verifyPill = v => pill(backupVerifyLabel(v) || v, v === 'ok' ? 'ok' : v === 'bad' ? 'danger' : 'grey');
const statusPill = s => pill(backupStatusLabel(s) || s, s === 'success' ? 'ok' : s === 'failed' ? 'danger' : s === 'running' ? 'warn' : 'grey');

export async function render(ctx) {
  const denial = adminOnlyDenial(ctx.store.user, 'backup');
  if (denial) return h('div', { class: 'permission-page' }, h('div', { class: 'card' },
    h('div', { class: 'card-bd' }, h('h3', {}, '无权限访问备份与恢复'), h('p', { class: 'sub' }, denial),
      h('button', { class: 'btn', onclick: () => ctx.go('dashboard') }, '返回看板'))));
  const host = h('div');
  const actionRids = new Map();
  const actionRid = key => {
    if (!actionRids.has(key)) actionRids.set(key, rid());
    return actionRids.get(key);
  };
  const finishAction = (key, error = null) => {
    /* 网络结果未知时保留请求号，重试才能回放；明确 4xx/5xx 则允许修改后重新发起。 */
    if (!error || error.status) actionRids.delete(key);
  };
  await reload();
  return host;

  async function reload() {
    clear(host).append(skeleton(3));
    let d;
    try { d = await api.get('/api/backups'); }
    catch (e) {
      clear(host).append(card('备份清单加载失败', h('div', {},
        note(e.message || '接口不可用', 'danger'),
        h('button', { class: 'btn primary mt4', onclick: () => reload() }, '重新加载'))));
      toastErr(e.message); return;
    }
    const plan = d.plan || {};
    const cap = plan.capability || {};
    const s = d.stats || {};
    const rows = (d.backups || []).filter(b => b.status !== 'deleted');
    const gone = (d.backups || []).length - rows.length;

    clear(host);

    /* ---- ⓪ 一句结论：现在这套备份安不安全、要不要马上动手 ---- */
    /* 判定来自服务端（依据与阈值只有一份），界面只照抄结论与等级，绝不自己再算一遍时限 */
    const v = d.verdict || {};
    put(host, note(h('div', {},
      h('b', {}, v.level === 'danger' ? '现在不能只靠自动备份：' : v.level === 'warn' ? '能用，但有一件事要留意：' : '备份状态正常，无需人工干预。'),
      v.level === 'ok' ? null : h('span', {}, v.text || ''),
      v.level === 'ok' && v.text ? h('div', { class: 'sub' }, v.text) : null),
      v.level === 'danger' ? 'danger' : v.level === 'warn' ? 'warn' : 'ok'));

    /* ---- ① 环境能力：能不能自动回退，先说清楚再谈操作 ---- */
    put(host, card('本环境能力', h('div', {},
      h('div', { class: 'row' },
        pill(cap.auto_restore ? '支持一键回退' : '不支持自动回退', cap.auto_restore ? 'ok' : 'warn'),
        cap.same_volume === false ? pill('库文件与备份仓不在同一磁盘', 'warn') : null),
      h('div', { class: 'sub mt4' }, plan.capability_text || ''),
      /* 决策信息在前，驱动与绝对路径折叠，避免技术细节压过“能不能回退”。 */
      h('details', { class: 'mt4' }, h('summary', { class: 'sub' }, '查看技术细节'),
        h('div', { class: 'row mt4' }, tag(`数据库 ${cap.db_driver || '—'}`, 'blue'), tag(`材料存储 ${cap.storage_driver || '—'}`, 'plain'), tag(`备份仓 ${cap.backup_store || '—'}`, 'plain')),
        h('div', { class: 'sub' }, `备份仓位置：${cap.backup_location || '—'}`),
        cap.same_volume === false ? h('div', { class: 'sub' }, `数据库文件位置：${cap.db_file || '—'}`) : null)),
      h('div', { class: 'sub' }, cap.materials_note || ''),
      h('div', { class: 'sub' }, cap.fetch_hint || '')));

    /* ---- ② 数字一览 ---- */
    put(host, h('div', { class: 'grid c6 mt4' },
      stat('可用备份', s.success ?? 0, s.keep ? `保留最近 ${s.keep} 份` : '', ''),
      stat('占用', fmtSize(s.bytes || 0), gone ? `另有 ${gone} 份已清理` : '不含已清理', ''),
      stat('最近成功', s.last_success_at ? fmtDT(s.last_success_at) : '尚无', '', s.last_success_at ? 'ok' : 'warn'),
      stat('最近失败', s.last_failed ? fmtDT(s.last_failed.at) : '无', s.last_failed ? String(s.last_failed.error || '').slice(0, 40) : '', s.last_failed ? 'danger' : ''),
      stat('下一次定时', plan.enabled ? fmtDT(plan.next_run_at) : '已停用', plan.enabled ? `每日 ${plan.at_time}` : '手动仍可执行', plan.enabled ? '' : 'grey'),
      stat('正在进行', d.running ? 1 : 0, d.running ? `${backupKindLabel(d.running.kind)} · ${fmtDT(d.running.started_at)}` : '无', d.running ? 'warn' : '')));

    /* ---- ③ 计划 ---- */
    const planBody = h('div', {},
      h('div', { class: 'row wrap' },
        h('button', {
          class: `btn ${plan.enabled ? '' : 'ghost'}`,
          onclick: () => savePlan({ enabled: !plan.enabled }),
        }, plan.enabled ? '定时备份：已启用' : '定时备份：已停用'),
        h('button', { class: 'btn', onclick: () => savePlan({}) }, '调整计划'),
        h('button', { class: 'btn primary', onclick: () => createNow() }, '立即备份'),
        h('button', { class: 'btn', onclick: () => runScheduled() }, '按定时逻辑试跑一次'),
        h('span', { class: 'sub' }, `每日 ${plan.at_time} · 保留 ${plan.keep} 份 · ${plan.include_materials ? '含材料' : '仅数据库'}`,
          plan.saved_at ? `（${fmtDT(plan.saved_at)} 更新）` : '')));
    put(host, card('备份计划', planBody, { sub: '手动备份不受计划限制，随时可做' }));

    /* ---- ④ 清单 ---- */
    put(host, card(`备份清单（${rows.length} 份）`,
      table({
        compact: true,
        columns: [
          { title: '时间', width: '150px', sortValue: b => b.created_at, render: b => fmtDT(b.created_at) },
          { title: '来源', width: '110px', sortValue: b => b.kind, render: b => tag(backupKindLabel(b.kind) || b.kind, b.kind === 'pre_restore' ? 'warn' : 'plain') },
          { title: '范围', width: '120px', sortValue: b => b.scope, render: b => backupScopeLabel(b.scope) || b.scope },
          { title: '状态', width: '90px', sortValue: b => b.status, render: b => statusPill(b.status) },
          /* 失败与已清理的行不再显示"校验通过"：那句话说的是"曾经校过、内容也还在"，
             而这两类行要么没有可校验的内容，要么内容已被收台清掉——留着只会让管理员以为还能用它回退。 */
          { title: '校验', width: '100px', render: b => b.status === 'success' ? verifyPill(b.verify_status) : tag('—', 'plain') },
          {
            title: '大小',
            align: 'right',
            width: '150px',
            sortValue: b => Number(b.total_bytes) || 0,
            render: b => h('div', {}, h('div', { class: 'mono' }, fmtSize(b.total_bytes)),
              h('div', { class: 'sub' }, `库 ${fmtSize(b.db_bytes)} · 材料 ${fmtN(b.material_count, 0)} 份`)),
          },
          { title: '说明', render: b => h('div', {}, h('div', { class: 'sub' },
            (b.status === 'success' ? (b.verify_message || b.note || b.error) : (b.error || b.note || b.verify_message)) || '—')) },
          {
            title: '操作',
            width: '404px',
            render: b => h('div', { class: 'ops' },
              b.status === 'success' ? h('button', { class: 'btn sm ghost', onclick: () => downloadOne(b) }, '下载') : null,
              b.status === 'success' ? h('button', { class: 'btn sm', onclick: () => doVerify(b) }, '校验') : null,
              b.status === 'success' ? h('button', { class: 'btn sm ghost', onclick: () => openDetail(b) }, '清单') : null,
              b.status === 'success' ? h('button', { class: 'btn sm ghost', onclick: () => togglePin(b) }, b.pinned ? '取消固定' : '固定') : null,
              b.status === 'success' && b.verify_status !== 'bad' ? h('button', { class: 'btn sm', onclick: () => openRestore(b) }, '回退到此份') : null,
              b.status !== 'running' ? h('button', { class: 'btn sm danger ghost', onclick: () => removeOne(b) }, '删除') : null),
          },
        ],
        rows,
        empty: '还没有备份。点上方「立即备份」打第一份。',
      })));

    /* ---- ⑤ 回退记录：回退失败并自动退回原状必须看得见，否则管理员以为已经回退成功 ---- */
    if ((d.restores || []).length) {
      put(host, card('回退记录', table({
        compact: true,
        columns: [
          { title: '时间', width: '150px', render: x => fmtDT(x.created_at) },
          { title: '回到哪一份', width: '150px', render: x => h('span', { class: 'mono' }, String(x.backup_id || '').slice(0, 8)) },
          {
            title: '结果',
            width: '150px',
            render: x => pill(restoreStatusLabel(x.status) || x.status,
              x.status === 'done' ? 'ok' : x.rolled_back ? 'warn' : x.status === 'failed' ? 'danger' : 'grey'),
          },
          { title: '回退前快照', width: '130px', render: x => x.pre_restore_id ? h('span', { class: 'mono' }, String(x.pre_restore_id).slice(0, 8)) : '—' },
          { title: '说明', render: x => h('span', { class: 'sub' }, x.error || x.message || '—') },
        ],
        rows: d.restores || [], empty: '还没有做过回退',
      })));
    }

    /* ---- 交互 ---- */
    async function downloadOne(b) {
      const big = Number(b.total_bytes || 0) > 100 * 1024 * 1024;
      if (big && !await confirmBox({
        title: '下载较大备份',
        message: `这份备份约 ${fmtSize(b.total_bytes)}，将打包成 zip 下载到本地。`,
        detail: '下载期间请保持页面打开；完成后可用该 zip 作为本地离线备份。',
        okText: '开始下载',
      })) return;
      try {
        if (big) {
          /* 大备份交给浏览器原生下载（流式落盘）：api.download 会先把整个 zip 读进内存做 Blob，
             GB 级备份会直接把标签页撑爆。Content-Disposition 由服务端给出，文件名不受影响。 */
          const f = document.createElement('iframe');
          f.style.display = 'none';
          f.src = `/api/backups/${encodeURIComponent(b.id)}/download`;
          document.body.appendChild(f);
          setTimeout(() => f.remove(), 120000);
          toastOk('已开始下载，请查看浏览器下载列表');
          return;
        }
        const name = await api.download(`/api/backups/${encodeURIComponent(b.id)}/download`);
        toastOk(`已下载 ${name}`);
      } catch (e) { toastErr(e.message || '备份下载失败'); }
    }

    async function savePlan(patch) {
      const fields = [
        { name: 'at_time', label: '每日触发时刻', value: patch.at_time ?? plan.at_time, placeholder: 'HH:mm', hint: '按服务器本地时间；到点若上一份还在跑则跳过' },
        { name: 'keep', label: '保留份数', type: 'number', value: patch.keep ?? plan.keep, hint: '更早的成功备份会被自动清理' },
        { name: 'include_materials', label: '默认包含材料', type: 'checkbox', value: patch.include_materials ?? plan.include_materials,
          hint: '默认不勾：每日只备系统产生的数据（库、评分、审计、快照）。材料是 PDF、体积大头且与库同盘，天天整份复制会把盘写满而并不增加安全性——请用服务器快照或单独同步 storage/ 目录。勾上后必须同时抬大体积上限 BACKUP_MAX_TOTAL_GB。' },
        { name: 'enabled', label: '启用定时备份', type: 'checkbox', value: patch.enabled ?? plan.enabled },
      ];
      formModal({
        title: '备份计划', size: 'wide',
        intro: '数值不写死在代码里：这里是唯一入口，改完下一次触发就按新值算。',
        fields,
        onSubmit: async v => {
          const r = await api.put('/api/backups/plan', {
            enabled: !!v.enabled, at_time: String(v.at_time || '').trim(),
            keep: Number(v.keep), include_materials: !!v.include_materials,
          });
          /* 调小保留份数时后端当场收掉多出来的旧份，这里必须把"收了几份"说清楚：
             不然管理员关掉弹层看到清单少了几行，会以为是系统自己删的 */
          toastOk(r.changed === false ? '备份计划没有变化'
            : Number(r.pruned) > 0 ? `备份计划已更新，并按新份数清理了 ${r.pruned} 份超出保留数的旧备份（固定份与回退前快照不动）`
              : '备份计划已更新');
          reload();
        },
      });
    }

    function createNow() {
      formModal({
        title: '立即备份', size: 'wide',
        intro: '备份包含数据库快照与清单（逐文件指纹）。范围选「数据库 + 材料」时会把每个材料对象（含历史版本）也复制一份，耗时随材料总量增长。',
        fields: [
          {
            name: 'scope', label: '备份范围', type: 'select', value: plan.include_materials ? 'full' : 'data',
            options: [{ value: 'data', label: backupScopeLabel('data') }, { value: 'full', label: backupScopeLabel('full') }],
          },
          { name: 'note', label: '备注（写清这次为什么备）', value: '', placeholder: '例如：评委名单定稿后' , colspan: true },
        ],
        onSubmit: async v => {
          const key = 'create';
          try {
            const r = await api.idem('/api/backups', { scope: v.scope, note: v.note || '' }, { headers: { 'X-Request-Id': actionRid(key) } });
            finishAction(key);
            if (r.verify === 'bad') toastErr(`备份已生成但校验不通过：${String(r.verify_message).slice(0, 80)}`);
            else toastOk(`备份完成 ${fmtSize(r.bytes)} · 材料 ${fmtN(r.materials, 0)} 份 · 校验通过`);
            if ((r.pruned || []).length) toastOk(`按保留策略清理了 ${r.pruned.length} 份更早的备份`);
            reload();
          } catch (e) { finishAction(key, e); throw e; }
        },
      });
    }

  async function runScheduled() {
    if (!await confirmBox({ title: '按定时逻辑试跑一次',
      message: '走与定时器完全相同的判定：未到点、今天已备过、或上一份还在跑，都不会新打一份。',
      okText: '试跑' })) return;
    try {
      const key = 'run-scheduled';
      let r;
      try { r = await api.idem('/api/backups/run-scheduled', {}, { headers: { 'X-Request-Id': actionRid(key) } }); }
      catch (e) { finishAction(key, e); throw e; }
      finishAction(key);
      const sk = r.result?.skipped;
      const why = { busy: '有备份正在跑', not_due: '还没到点', already_done: '今天已经备过', plan_error: '计划读取出错',
        backoff: `上次定时失败后正在退避（下一次自动尝试 ${r.result.retry_after || '稍后'}）` }[sk] || sk;
      /* ran:false 是"真的打了一份但失败了"（盘满、校验不过、写不出去），
         与 skipped 的"按规则没到打的时候"是两件事。原判断只看 skipped，于是失败被 toastOk 报成成功。
         skipped 里还要再分一层：plan_error 是计划读不出来（配置/库故障），不是"今天不用备"，
         报成绿色"未执行"会把故障伪装成正常。 */
      if (r.result?.ran === false) toastErr(`试跑失败：${r.result.error || '备份执行出错'}`);
      else if (sk === 'plan_error') toastErr(`试跑失败：备份计划读不出来——${r.result.error || why}`);
      else toastOk(sk ? `未执行：${r.result.reason || why}` : '已按定时逻辑打出一份');
      reload();
    } catch (e) { toastErr(e.message); }
  }

    async function doVerify(b) {
      try {
        const r = await api.post(`/api/backups/${b.id}/verify`);
        if (r.status === 'ok') toastOk(`校验通过：${r.files} 个文件逐个核对${r.db_check && r.db_check.ok ? '，数据库快照 integrity_check 通过' : ''}`);
        else modal({ title: '校验不通过', size: 'wide', body: note(h('div', {}, h('b', {}, r.message),
          h('div', { class: 'sub' }, '这份备份不能用作还原点。可以删掉它再打一份新的。')), 'danger') });
        reload();
      } catch (e) { toastErr(e.message); }
    }

    async function togglePin(b) {
      try {
        await api.post(`/api/backups/${b.id}/pin`, { pinned: !b.pinned });
        toastOk(b.pinned ? '已取消固定' : '已固定：保留策略不会自动清理这一份');
        reload();
      } catch (e) { toastErr(e.message); }
    }

    async function removeOne(b) {
      const head = String(b.id).slice(0, 8).toUpperCase();
      if (!await confirmBox({
        title: '删除这份备份', danger: true, okText: '下一步',
        message: `将删除 ${fmtDT(b.created_at)} 的${backupKindLabel(b.kind)}（${backupScopeLabel(b.scope)}，${fmtSize(b.total_bytes)}，材料 ${fmtN(b.material_count, 0)} 份）。`,
        detail: '删掉后备份仓里这一整份内容就没了，无法再用它回退。届次、评审对象、评分本身不受影响。',
      })) return;
      const code = await inputBox({ title: '输入备份号开头确认', label: `请输入「${head}」`, expect: head });
      if (code === null) return;
      try {
        const r = await api.del(`/api/backups/${b.id}`, { ack: true, confirm_code: code });
        toastOk(`已删除，释放 ${fmtSize(r.bytes || 0)}`);
        reload();
      } catch (e) { toastErr(e.message); }
    }

    /* ---- 清单详情 ---- */
    async function openDetail(b) {
      const body = h('div', {}, h('div', { class: 'skel' }));
      const m = modal({ title: `备份清单 · ${String(b.id).slice(0, 8)}`, size: 'xwide', body });
      let d;
      try { d = await api.get(`/api/backups/${b.id}`); }
      catch (e) { clear(body).append(note(`读取失败：${e.message}`, 'danger')); return; }
      const mf = d.manifest || {};
      const env = mf.app || {};          // 运行环境三项写在 manifest.app 下；从顶层读会渲染成 undefined
      const counts = mf.counts || {};
      const now = mf.counts_now || {};
      const diff = Object.keys(counts).filter(k => Number(counts[k]) !== Number(now[k]));
      clear(body).append(
        note(h('div', {}, h('b', {}, `${fmtDT(mf.created_at)} · ${backupScopeLabel(mf.scope)} · ${backupKindLabel(mf.kind)}`),
          h('div', {}, `数据库 ${env.db_driver || b.db_driver || '—'} · 材料存储 ${env.storage_driver || b.storage_driver || '—'} · 备份仓 ${env.backup_store || b.store || '—'}`))),
        h('div', { class: 'row mt4' },
          stat('数据库快照', fmtSize((mf.database || {}).size || 0), String((mf.database || {}).sha256 || '').slice(0, 16) + '…', ''),
          stat('材料对象', fmtN((mf.files || []).length, 0), fmtSize((mf.files || []).reduce((a, f) => a + Number(f.size || 0), 0)), ''),
          stat('表数', fmtN(Object.keys(counts).length, 0), diff.length ? `${diff.length} 张与当前不同` : '与当前一致', diff.length ? 'warn' : 'ok')),
        (mf.issues || []).length
          ? note(h('div', {}, h('b', {}, `备份时发现 ${mf.issues.length} 处材料指纹与库里记录不一致`),
            h('div', { class: 'sub' }, mf.issues.slice(0, 6).map(x => `${x.key}：${x.why}`).join('　|　'))), 'warn')
          : note('材料对象指纹与库里记录逐条一致', 'ok'),
        h('h4', { style: { margin: '14px 0 6px' } }, '各表行数（备份时 / 现在）'),
        table({
          compact: true,
          columns: [
            { title: '表', width: '220px', render: x => x.k },
            { title: '备份时', align: 'right', width: '110px', mono: true, render: x => fmtN(x.then, 0) },
            { title: '现在', align: 'right', width: '110px', mono: true, render: x => fmtN(x.now, 0) },
            { title: '', width: '90px', render: x => (Number(x.then) === Number(x.now) ? tag('一致', 'plain') : tag('已变化', 'warn')) },
          ],
          rows: Object.entries(counts).map(([k, v]) => ({ k, then: v, now: now[k] ?? 0 })),
          empty: '清单里没有行数记录',
        }),
        h('h4', { style: { margin: '14px 0 6px' } }, `文件（${(mf.files || []).length + 1} 个，含清单本身）`),
        table({
          compact: true,
          columns: [
            { title: '键', render: x => h('span', { class: 'mono' }, x.key) },
            { title: '大小', align: 'right', width: '110px', render: x => fmtSize(x.size) },
            { title: '指纹', width: '150px', render: x => h('span', { class: 'sub mono' }, String(x.sha256 || '').slice(0, 12)) },
          ],
          rows: [mf.database, ...(mf.files || [])].filter(Boolean).slice(0, 300),
          empty: '无',
        }),
        h('div', { class: 'sub mt4' }, `位置：${d.location}${(mf.files || []).length > 300 ? '（文件列表仅显示前 300 条）' : ''}`));
      void m;
    }

    /* ---- 回退：影响面 → 确认 → 执行 ---- */
    async function openRestore(b) {
      const body = h('div', {}, h('div', { class: 'skel' }));
      const m = modal({ title: `回退到 ${fmtDT(b.created_at)} 的备份`, size: 'xwide', body });
      let imp;
      try { imp = await api.get(`/api/backups/${b.id}/restore-impact`); }
      catch (e) { clear(body).append(note(`影响面读取失败：${e.message}`, 'danger')); return; }
      const want = { materials: true };
      const grid = h('div');
      const draw = () => {
        clear(grid).append(
          note(h('div', {},
            h('b', {}, `这份备份的内容：数据库 ${fmtSize(b.db_bytes)}，材料 ${fmtN(b.material_count, 0)} 份`),
            h('div', {}, imp.reason),
            h('div', { class: 'sub' }, `回退前系统会先自动打一份「回退前快照」；中途任何一步失败都会自动退回现在的状态。`)),
            imp.can_auto ? '' : 'warn'),
          h('div', { class: 'row mt4' },
            pill(imp.quiet ? '界面空闲' : `有 ${imp.inflight} 个请求正在处理`, imp.quiet ? 'ok' : 'warn'),
            tag(`允许在途请求 ${fmtN(imp.quiet_limit, 0)} 个`, 'plain'),
            (imp.review_active_batches || []).length
              ? tag(`${imp.review_active_batches.length} 个届次正在评审/已汇总`, 'warn') : tag('没有进行中的评审', 'plain')),
          h('h4', { style: { margin: '14px 0 6px' } }, '与当前数据的差异（回退后这些差异会消失）'),
          table({
            compact: true,
            columns: [
              { title: '表', width: '220px', render: x => x.table },
              { title: '备份时', align: 'right', width: '110px', mono: true, render: x => fmtN(x.then, 0) },
              { title: '现在', align: 'right', width: '110px', mono: true, render: x => fmtN(x.now, 0) },
              { title: '差', align: 'right', width: '110px', mono: true, render: x => fmtN((x.now ?? 0) - (x.then ?? 0), 0) },
            ],
            rows: imp.table_diffs || [], empty: '行数完全一致',
          }),
          h('h4', { style: { margin: '14px 0 6px' } }, '回退范围'),
          h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: want.materials, onchange: e => { want.materials = e.target.checked; draw(); } }),
            `同时还原 ${fmtN(imp.materials_will_touch, 0)} 个材料对象`,
            h('span', { class: 'sub' }, imp.scope === 'full'
              ? (imp.materials_requested ? '不勾选时只换数据库，材料保持现状' : '本环境材料不参与自动还原，将只换数据库')
              : '这份备份只含数据库，材料不参与')),
          ...(imp.warnings || []).map(w => note(w, 'warn')));
      };
      draw();
      const btn = h('button', { class: 'btn danger lg', onclick: () => confirmAndRun() }, '查看影响并确认回退');
      put(body, grid, h('div', { class: 'row between mt4' },
        h('span', { class: 'sub' }, `确认码：${imp.confirm_code}`),
        h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => m.close() }, '取消'), btn)));

      async function confirmAndRun() {
        if (!imp.can_auto) { toastErr('本环境不支持自动回退，请按下方步骤在库外执行'); return; }
        if (!imp.quiet) { toastErr('还有请求在处理中，请等界面空闲后再回退'); return; }
        /* 第一轮：承认"这是把现在的数据替换掉"。范围必须按这一份备份实际装了什么来说——
           默认每日备份只含数据库，若仍写"材料版本全部按那份备份还原"，管理员会在回退后
           才发现 PDF 还是今天的样子（而文件名的指纹已和库里的记录不一致），这句话就成了误导。
           M-20：还要把"本次是否勾选了材料"和"环境是否支持材料自动还原"一起算进来，
           不能只看 scope=full。 */
        const withMaterials = !!imp.materials_requested && want.materials;
        const materialSkipReason = !imp.materials_requested
          ? (imp.scope === 'full' ? '本环境不支持材料自动还原' : '这份备份不含材料')
          : '本次未勾选“同时还原材料”';
        if (!await confirmBox({
          title: '回退会替换当前全部数据', danger: true, okText: '我了解了后果',
          message: withMaterials
            ? `系统数据将回到 ${fmtDT(imp.created_at)} 那一刻：评审对象、分组、评委名单、评分提交、材料版本全部按那份备份还原。`
            : `系统数据将回到 ${fmtDT(imp.created_at)} 那一刻：评审对象、分组、评委名单、评分提交按那份备份还原；`
              + `评审材料的 PDF 不会被回退（${materialSkipReason}）。`,
          detail: `备份之后发生的改动会消失（当前与备份时行数不同的表有 ${(imp.table_diffs || []).length} 张）。${(imp.review_active_batches || []).length ? '正在评审的届次也会一起被替换。' : ''}`,
        })) return;
        /* 第二轮：勾选"接受正在进行的评审一起被替换" */
        let acceptLive = false;
        const code = await inputBox({
          title: '二次确认', step2: true,
          label: `请输入备份号开头「${imp.confirm_code}」`, expect: imp.confirm_code,
          check: { on: v => { acceptLive = v; }, text: (imp.review_active_batches || []).length
            ? `我了解有 ${(imp.review_active_batches || []).length} 个届次处于评审中/已汇总，它们的评分${withMaterials ? '与材料' : ''}会一起被替换`
              + (withMaterials ? '' : `（${materialSkipReason}，PDF 不会被回退）`) : null },
        });
        if (code === null) return;
        /* 第三轮：最后一眼，执行 */
        if (!await confirmBox({
          title: '确认执行回退', danger: true, okText: '执行回退',
          message: '将断开数据库连接、把当前库文件移入隔离区并换上快照，期间其他请求会被短暂拒绝。',
          detail: want.materials && imp.materials_requested ? `同时按清单还原 ${fmtN(imp.materials_will_touch, 0)} 个材料对象。` : '本次只还原数据库。',
        })) return;
        btn.disabled = true;
        try {
          const key = `restore:${imp.backup.id}:${want.materials}`;
          let r;
          try {
            r = await api.idem(`/api/backups/${imp.backup.id}/restore`, {
              ack: true, accept_live: acceptLive, confirm_code: code, include_materials: want.materials,
            }, { headers: { 'X-Request-Id': actionRid(key) } });
          } catch (e) { finishAction(key, e); throw e; }
          finishAction(key);
          /* 回退可能耗时很久：用户已关弹层或离开本页时，不再弹“回退完成”幽灵层。 */
          if (!m.el.isConnected || !host.isConnected) return;
          m.close();
          modal({
            title: '回退完成', size: 'wide',
            body: note(h('div', {}, h('b', {}, `系统数据已回到 ${fmtDT(r.restored_at)}`),
              h('div', {}, `已还原材料 ${fmtN(r.materials_restored, 0)} 个（${fmtN(r.materials_skipped, 0)} 个原本就一致）`),
              h('div', { class: 'sub' }, `回退前的状态已另存为一份「回退前快照」：${String(r.pre_restore_backup_id).slice(0, 8)}，随时可以从它再退回去。`)), 'ok'),
          });
          await reload();
        } catch (e) {
          toastErr(e.message);
          reload();
        } finally { btn.disabled = false; }
      }
    }
  }
}

/** 带输入框（可选一个复选框）的确认弹层；取消返回 null */
function inputBox({ title, label, expect, check = null, step2 = false }) {
  return new Promise(resolve => {
    let done = false;
    const inp = h('input', { type: 'text', placeholder: expect, autocomplete: 'off' });
    let box = null;
    if (check) {
      box = h('input', { type: 'checkbox', onchange: e => check.on && check.on(e.target.checked) });
      if (check.on) check.on(false);
    }
    const okBtn = h('button', { class: 'btn danger', onclick: () => finish() }, step2 ? '下一步' : '确认');
    const finish = () => {
      const v = String(inp.value || '').trim().toUpperCase();
      if (v !== String(expect).toUpperCase()) { err.textContent = `请输入「${expect}」（备份号开头，不区分大小写）`; inp.select(); return; }
      if (check && check.on && !box.checked) { err.textContent = '请先勾选上面那项确认'; return; }
      done = true; m.close(); resolve(v);
    };
    const err = h('div', { class: 'err-text' });
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') finish(); });
    const m = modal({
      title,
      size: 'wide',
      onClose: () => { if (!done) resolve(null); },
      body: h('div', {},
        h('div', { class: 'sub' }, label),
        h('div', { style: { marginTop: '6px' } }, inp),
        check && check.text ? h('label', { class: 'check', style: { marginTop: '10px' } }, box, check.text) : null,
        err),
      footer: h('div', { class: 'row right' },
        h('button', { class: 'btn', onclick: () => { m.close(); } }, '取消'), okBtn),
    });
  });
}
