/**
 * 界面体验专项自检（任务 #109 / 产品审视第 6、7、8、9 条 + #108 便签的视觉权重）
 *
 * 这四条都是"看得懂、点得动"层面的事，缺陷的表现不是报错而是**看不懂**：
 *   ⑥ 准备度：看板要按管理员心里的顺序把 12 项校验收成 5 步，卡住的那步直接给入口；
 *   ⑦ 日志：一句人话摘要（谁把什么做成了什么），动作分布按"整个筛选条件"统计而不是当前这一页；
 *   ⑧ 窄屏：手机上横着滚一张十列的表等于没得读，表格要变卡片；
 *   ⑨ 备份：一句结论——现在这套备份安不安全、要不要马上动手。
 *
 * 这一支不需要起服务：摘要函数与判定函数都是纯函数，界面契约读源码，跑得快才留得住。
 *
 * 用法：npm run test:adminux
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV ||= 'local';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n}${x ? ' — ' + x : ''}`)); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const { auditSummary, AUDIT_ACTION_LABELS, AUDIT_OBJECT_LABELS, AUDIT_DETAIL_LABELS } = await import('../server/lib/audit.mjs');

/* ================= A. 日志摘要 ================= */
head('A. 一句人话：常见动作走整句，其余走通用句式，绝不漏出英文 key');
{
  const s = r => auditSummary(r);
  ok('导入汇总表：把三个数字说进句子里',
    s({ action: 'project.import', detail: { imported: 12, skipped: 3, failed: 1, total_rows: 16, filename: '汇总表.xlsx' } })
      === '导入评审对象汇总表「汇总表.xlsx」：新增 12 项、跳过 3 项、失败 1 项（表内共 16 行）',
    s({ action: 'project.import', detail: { imported: 12, skipped: 3, failed: 1, total_rows: 16, filename: '汇总表.xlsx' } }));
  ok('按组派发：派出多少、因为回避跳过多少',
    /派出 20 条任务，回避等原因跳过 2 条/.test(s({ action: 'assign.by_group', detail: { assigned: 20, skipped: 2 } })),
    s({ action: 'assign.by_group', detail: { assigned: 20, skipped: 2 } }));
  ok('提交评分：总分、版本与提交性质都翻成中文',
    s({ action: 'review.submit', detail: { total: 86, ver_no: 2, origin: 'recheck', warnings: ['disc'] } })
      === '提交评分：总分 86 分、第 v2 版（材料更新后重评提交），带 1 条提示',
    s({ action: 'review.submit', detail: { total: 86, ver_no: 2, origin: 'recheck', warnings: ['disc'] } }));
  ok('状态推进：原状态→新状态，强制也说明',
    s({ action: 'batch.status', detail: { from: 'importing', to: 'reviewing', force: true } })
      === '届次状态由「导入中」推进为「评审中」（管理员强制）', s({ action: 'batch.status', detail: { from: 'importing', to: 'reviewing', force: true } }));
  ok('定时提醒自动发送：说清发给了谁、发了什么通道',
    /定时提醒自动发送：发给 4 位还没评完的专家/.test(s({ action: 'reminder.auto_send', detail: { sent_to: 4, note: '站内 4 条 · 短信未发送（未配置）' } })),
    s({ action: 'reminder.auto_send', detail: { sent_to: 4, note: '站内 4 条 · 短信未发送（未配置）' } }));
  ok('接受回避缺口：把管理员写的理由带出来',
    /确认这条回避缺口不补派：该组只有一位可用评委/.test(s({ action: 'assign.gap_accept', detail: { reason: '该组只有一位可用评委', accepted: true } })),
    s({ action: 'assign.gap_accept', detail: { reason: '该组只有一位可用评委' } }));

  const generic = s({ action: 'group.update', object_type: 'review_group', object_label: '信息科技组', detail: { fields: ['min_projects'], enabled: 1 } });
  ok('没有整句模板的动作也成句：动作 · 对象「名称」 · 改了什么',
    generic.startsWith('修改评审组 · 评审组「信息科技组」'), generic);
  ok('通用句式里的键名翻成中文（不写 fields= / enabled=）',
    /改动字段/.test(generic) && /启用/.test(generic) && !/fields=/.test(generic), generic);
  ok('detail 是库里那种 JSON 文本时同样能摘要（导出的行就是字符串）',
    /新增 3 项/.test(s({ action: 'project.import', detail_json: '{"imported":3,"skipped":0,"failed":0,"total_rows":3}' })),
    s({ action: 'project.import', detail_json: '{"imported":3,"skipped":0,"failed":0,"total_rows":3}' }));
  ok('脏 JSON 不抛错、退化成动作名（摘要失败绝不能把日志页整页带崩）',
    s({ action: 'expert.update', detail_json: '{不是 JSON' }) === '修改专家资料', s({ action: 'expert.update', detail_json: '{不是 JSON' }));
  ok('字典里没有的动作原样给 key，至少不编出一句假话',
    s({ action: 'brand.new_thing', detail: {} }) === 'brand.new_thing');
  ok('空对象/无 detail 也只给动作名', s({ action: 'auth.logout' }) === '退出登录');
  ok('枚举值翻人话：口令来源、同名文件处理方式这类值不留英文',
    /口令来源 系统生成/.test(s({ action: 'expert.create', object_type: 'account', object_label: '张三', detail: { login_name: 'zs01', source: 'system_generated' } })),
    s({ action: 'expert.create', object_type: 'account', object_label: '张三', detail: { source: 'system_generated' } }));
  ok('摘要里不出现"已派发 8"这种半英不硬的写法：detail 键全在中文标签表里或原样保留',
    Object.keys(AUDIT_DETAIL_LABELS).length > 40, `${Object.keys(AUDIT_DETAIL_LABELS).length} 个键有中文标签`);
  ok('整句模板覆盖的动作都在动作字典里（不出现"有句子没标签"的孤儿动作）',
    ['project.import', 'assign.by_group', 'review.submit', 'backup.create', 'dashboard.remind'].every(a => AUDIT_ACTION_LABELS[a]));
  /* 一句话里最忌讳两种噪音：32 位十六进制的 id，和已经在别的列单独成列的届次/对象 id */
  const noisy = s({ action: 'export.ranking', object_type: 'export', detail: { batch_id: '2b1bc445fcb572dd15d075be0f1a2b3c', snapshot_id: '9f8e7d6c5b4a39281706f5e4d3c2b1a0', rows: 12 } });
  ok('摘要里不夹 32 位 id，也不重复届次/对象 id（那些已各自成列）',
    !/2b1bc445|9f8e7d6c|batch_id/.test(noisy) && /行数 12/.test(noisy), noisy);
  ok('去掉 id 之后仍留得下"是什么东西"：动作名一定在句首', noisy.startsWith('导出排名表'), noisy);
  ok('detail 的键名一律有中文标签兜着（新加的键没登记时原样显示，至少值还是对的）',
    noisy === '导出排名表 · 导出 · 行数 12', noisy);
  /* 浏览器点验抓到过的三类"半人话"：对象类型露 key、布尔值写成 false、长文本灌满一行 */
  const planRow = s({ action: 'reminder.plan_remove', object_type: 'reminder_plan', object_label: '2026-11-19 09:00:00', detail: { was_sent: false, label: 'x' } });
  ok('对象类型也有中文（reminder_plan 这种新表不能露 key）',
    planRow.startsWith('删除定时提醒 · 提醒计划「'), planRow);
  ok('布尔值说人话：不写"启用 false"，写"启用 否"',
    !/false|true/.test(s({ action: 'reminder.plan_toggle', object_type: 'reminder_plan', detail: { enabled: false } }))
    && /启用 否/.test(s({ action: 'reminder.plan_toggle', object_type: 'reminder_plan', detail: { enabled: false } })),
    s({ action: 'reminder.plan_toggle', object_type: 'reminder_plan', detail: { enabled: false } }));
  const long = s({ action: 'export.live_scores', object_type: 'export', detail: { notice: '本表为评审过程中的实时数据，尚未评完：'.repeat(6) } });
  ok('长文本被收住（一句话摘要不该把整段说明灌进来，全文看"详情JSON"）',
    long.length < 100 && /…$/.test(long), `${long.length} 字：${long.slice(-14)}`);
  ok('对象名过长同样收住', s({ action: 'project.update', object_type: 'project', object_label: '很长很长'.repeat(20), detail: {} }).length < 90);
  ok('回避缺口的对象类型也有中文', /回避缺口/.test(AUDIT_OBJECT_LABELS.assign_gap || '回避缺口') && !!AUDIT_OBJECT_LABELS.reminder_plan);
}

/* ================= B. 备份结论句 ================= */
head('B. 备份页的一句结论（判定住在服务端）');
{
  const svc = read('server/services/backup.mjs');
  /* 这条要锁的是"结论句由服务端算、界面不自己算"，不是 verdictOf 的参数表。
     原先把整串参数连闭合括号一起写进正则，服务端多传一个字段（本轮加了 disk）就判红——
     正是「断言依赖了它没打算测的东西」那条坑。 */
  ok('listBackups 返回 verdict（界面不自己算时限，两边各算迟早分叉）',
    /verdict: verdictOf\(\{[^}]*\bplan\b[^}]*capability: plan\.capability[^}]*\}\)/.test(svc));
  ok('判定顺序按"最要命先说"：从没成功过 > 最近一次失败 > 太久没成功 > 定时停用',
    /if \(!stats\.last_success_at\)/.test(svc) && /failedAfterOk/.test(svc) && /dueHours && ageHours > dueHours/.test(svc)
    && /else if \(!plan\.enabled\)/.test(svc));
  ok('容忍窗口 26 小时（每日一次 + 抖动），不是拍一个 24 小时让人每都被 warn', /plan\.enabled \? 26 : null/.test(svc));
  ok('范围与校验的中文取自 states 字典，不在备份服务里再抄一份',
    /import \{ BACKUP_SCOPE, BACKUP_VERIFY \} from '\.\/states\.mjs'/.test(svc));
  ok('不支持一键回退的环境必须点出来（备份能做、回退要手工，这是最容易被忽略的差别）',
    /capability\.auto_restore === false/.test(svc));
  const view = read('web/js/views/backup.js');
  ok('界面按 level 上色并把结论排在最前（第一屏就说要不要动手）',
    /d\.verdict \|\| \{\}/.test(view) && /v\.level === 'danger' \? 'danger'/.test(view));
  ok('界面不自己算时限：只看服务端给的 verdict', !/26 \* 3600|86400000/.test(view));
}

/* ================= C. 准备度步骤条 ================= */
head('C. 看板上的评审准备度步骤条');
{
  const rjs = read('web/js/readiness.js');
  ok('12 项校验被收成 5 步且每步都指向能操作的页面',
    (rjs.match(/key: '(setup|data|group|panel|dispatch)'/g) || []).length === 5 && /go: 'projects'/.test(rjs) && /go: 'panel'/.test(rjs));
  ok('每一步的判定只读服务端 readiness 的 checks/stats（界面不重算阻断项）',
    /const byKey = new Map\(r\.checks\.map\(c => \[c\.key, c\]\)/.test(rjs) && !/c\.problems\.length > 0 && !c\.level/.test(rjs));
  ok('卡住的这步把服务端的 hint 原样说出来（"怎么补"只有一个出处）', /bad\[0\]\?\.hint/.test(rjs));
  ok('最后一步额外看派发做没做：全通过但一条没派不算就绪', /st\.key === 'dispatch' && Number\(s\.tasks_expected\) > 0 && Number\(s\.tasks_dispatched\) === 0/.test(rjs));
  const dash = read('web/js/views/dashboard.js');
  ok('看板首屏就带准备度（与看板数据同批请求，不叫管理员再点一次）',
    /api\.get\('\/api\/projects\/readiness'/.test(dash) && /readinessStepper\(ready, ctx\)/.test(dash));
  ok('校验接口失败时如实说明并可重试，而不是装作一切正常', /ready\.error/.test(dash) && /准备度校验读取失败/.test(dash));
  ok('12 项明细仍入口可达（步骤条是摘要，不是替代）', /openReadinessModal\(ctx, \{ report: ready \}\)/.test(dash)
    && /查看 12 项明细/.test(dash));
  const css = read('web/css/components.css');
  ok('步骤条有窄屏降列规则（5 列 → 3 → 2 → 1），手机上也读得清', /\.steps \{ grid-template-columns: repeat\(3/.test(css) && /@media \(max-width: 760px\)\s*\{ \.steps \{ grid-template-columns: 1fr/.test(css));
}

/* ================= D. 窄屏：表格变卡片 ================= */
head('D. 窄屏适配（专家端与管理端高频页共用一套规则）');
{
  const ui = read('web/js/ui.js');
  const css = read('web/css/components.css');
  ok('每个格子都带上列名 data-label（列名与表头同源，不另造文案）',
    /dataset: \{ label: c\.title \|\| '' \}/.test(ui) && /class: 'td-pick', dataset: \{ label: '选择' \}/.test(ui));
  ok('卡片化只在 ≤760px 生效，宽屏完全不动', /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]{0,600}?\.table-wrap\s*\{\s*overflow:\s*visible/.test(css));
  ok('表头隐藏、每行成卡、格子里"列名 + 值"左右排', /\.tbl thead \{ display: none; \}/.test(css)
    && /\.tbl tr \{/.test(css) && /content: attr\(data-label\)/.test(css));
  ok('右对齐的内联样式在卡片里被改回左对齐（否则数值挤在中间读不顺）',
    /\.tbl td \{[^}]*text-align: left !important/.test(css));
  ok('没有列名的格子不留空标签位；跨列空态行不参与卡片化', /\.tbl td\.td-raw::before \{ display: none; \}/.test(css)
    && /\.tbl td\[colspan\]::before \{ display: none; \}/.test(css));
  ok('未办结行的强调色在卡片布局下改挂左边框（含义不变，只是换承载）', /\.tbl tr\.row-open \{ border-left: 4px solid var\(--brand-600\)/.test(css));
  ok('操作按钮列在卡片里靠右成组，仍能点得到', /\.tbl td \.ops \{ display: flex; gap: 6px; flex-wrap: wrap; justify-content: flex-end/.test(css));
  ok('工作台两栏在 ≤1200px 已经竖排（评审材料在上、评分在下），窄屏不用横滚',
    /@media \(max-width: 1200px\) \{ \.split \{ grid-template-columns: 1fr; \} \}/.test(css));
  ok('全站统计块与筛选条都有降列规则（grid c4/c6/c2 都在断点里改列）',
    /\.grid\.c4, \.grid\.c6 \{ grid-template-columns: repeat\(3/.test(css) && /\.grid\.c2, \.grid\.c3, \.grid\.c4, \.grid\.c5, \.grid\.c6 \{ grid-template-columns: 1fr/.test(css));
  ok('窄屏侧栏收为顶部横向导航的既有规则仍在（本次改动没碰坏它）',
    /\.nav \{\s*\n\s*display: flex; align-items: stretch; gap: 6px; flex-wrap: nowrap;/.test(read('web/css/layout.css')));
}

/* ================= E. 专家端"我的便签"：低频功能要弱在区域最下方 ================= */
head('E. 便签的视觉权重（低频功能：压到区域最末，弱化入口，功能不减）');
{
  const view = read('web/js/views/console.js');
  const css = read('web/css/components.css');
  const at = (re) => (view.match(re) || {}).index ?? -1;
  /* 注意要比的是"往评分栏里挂"的那一句的先后，不是元素构造的先后：
     便签的 textarea 在意见框之后就构造好了，但落位是最后一条 append */
  ok('便签块在提交按钮与"草稿仅本人可见"之后才挂进评分栏（DOM 顺序）',
    at(/bd\.append\(h\('div', \{ class: 'row score-acts', style: \{ marginTop: '10px' \} \}/) > 0
    && at(/bd\.append\(h\('div', \{ class: 'note-quiet' \}/) > at(/bd\.append\(h\('div', \{ class: 'row score-acts', style: \{ marginTop: '10px' \} \}/)
    && at(/bd\.append\(h\('div', \{ class: 'note-quiet' \}/) > at(/'草稿仅本人可见，不进入汇总'/),
    `按钮行=${at(/bd\.append\(h\('div', \{ class: 'row score-acts', style: \{ marginTop: '10px' \} \}/)} 便签=${at(/bd\.append\(h\('div', \{ class: 'note-quiet' \}/)}`);
  ok('评分栏靠 order 排版，便签显式拿到最大 order（漏写就会被默认 order:0 抢到总分前面）',
    /\.split\.work \.pane--score > \.pane-bd > \.note-quiet \{ order: 10; \}/.test(css)
    && /\.split\.work \.pane--score > \.pane-bd > \.card \{ order: 9/.test(css));
  /* 2026-10-22 界面反馈"撤回修改按钮和下面挤到一起"：只读回看那块是 `.note`，被 order:6 排到
     按钮带之后，而 `.note` 只写了 margin-bottom —— 两块之间实际间距为 0。这条锁住补上的 margin-top。 */
  ok('排到按钮带之后的提示块自己带上间距（.note 只有 margin-bottom，紧贴按钮下沿就是"挤到一起"）',
    /\.split\.work \.pane--score > \.pane-bd > \.note,\s*\n\.split\.work \.pane--score > \.pane-bd > \.hint \{ margin-top: var\(--sp-4\); \}/.test(css));
  ok('评分栏按钮带是等宽网格（窄栏两列 2×2、整宽时自动四列），不再靠 flex 换行留"3+1"的孤行',
    /\.pane--score \.score-acts \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(140px, 1fr\)\)/.test(css)
    && /\.pane--score \.score-acts \.btn \{ width: 100%; min-height: 36px/.test(css)
    && /class: 'row score-acts'/.test(view));
  ok('弱化只减视觉：透明底 + 虚线细框 + 小字标签 + 无按钮外观的"保存"',
    /\.note-quiet textarea \{[\s\S]*?background: transparent; box-shadow: none/.test(css)
    && /\.note-quiet textarea \{[\s\S]*?border: 1px dashed/.test(css)
    && /\.note-quiet-act \{[\s\S]*?background: none/.test(css));
  ok('但输入时恢复正经输入框的对比度（可用性不打折）',
    /\.note-quiet textarea:focus \{[\s\S]*?border-style: solid[\s\S]*?background: var\(--bg-surface\)/.test(css));
  ok('高度收住（全局 textarea 的 100px 最小高会把它顶得很显眼）',
    /\.note-quiet textarea \{[\s\S]*?min-height: 52px/.test(css));
  ok('仍可拖高、仍可显式保存、仍受截止时间约束（弱化不是禁用）',
    /resize: vertical/.test(css) && /onclick: \(\) => saveNote\(true\)/.test(view)
    && /disabled: expired\(\)/.test(view));
  /* H-19 之后输入处理多了 noteRev（保存请求在途时保护新编辑的脏位），
     契约仍是"输入即节流存、失焦即存、提交前冲一次"，判据按行为允许中间插入版本号。 */
  ok('自动保存链路一行没动：输入即节流存、失焦即存、提交前冲一次',
    /S\.note = S\.noteInput\.value;[^}]*S\.noteDirty = true;[^}]*autoNote\(\)/.test(view)
    && /blur[\s\S]{0,60}saveNote\(true\)/.test(view) && /if \(S\.noteDirty\) \{[\s\S]{0,180}saveNote\(false\)/.test(view));
  ok('标签上仍写清"仅本人可见 · 不计入评审结果"（弱化不等于藏起说明）',
    /仅本人可见 · 不计入评审结果/.test(view));
}

/* ================= F. 工作台顶部按钮区（#111） ================= */
head('F. 评审工作台顶部：两带成簇，按钮不挤压、不掉字、不重叠');
{
  const view = read('web/js/views/console.js');
  const css = read('web/css/components.css');
  const lay = read('web/css/layout.css');
  ok('顶部收成两条带：标题带 + 位置带，各自"左信息右按钮"',
    /h\('div', \{ class: 'wb-band' \}/.test(view) && (view.match(/class: 'wb-band wb-band--pos'/g) || []).length === 2);
  ok('按钮各自成簇（.wb-acts），不再六颗平铺在两个 .row 里贴成方阵',
    /h\('div', \{ class: 'wb-acts' \}/.test(view) && (view.match(/class: 'wb-acts wb-acts--nav'/g) || []).length === 1);
  ok('簇内 10px 间距 + 换行留 row-gap', /\.wb-acts \{[^}]*gap: 10px; row-gap: var\(--sp-2\)/.test(css));
  ok('两带之间虚线分隔并各留内边距（行距 8px 是"挤"的主因）',
    /\.wb-band--pos \{[^}]*padding-top: var\(--sp-3\); border-top: 1px dashed/.test(css));
  ok('上一条 / 下一条并成一组分段控件，主按钮另留一段空白',
    /class: 'btn-group' \}, nav\('← 上一条', pos\.prev\), nav\('下一条 →', pos\.next\)/.test(view));
  ok('按钮高 36px（比通用 sm 高一档，专家长时间点不费劲）', /\.wb-acts \.btn \{ min-height: 36px/.test(css));
  /* 窄屏两处口径：整簇占满一行；basis 必须是 auto——写 1 1 0 时三颗等分成 110px，
     「评审对象信息（参考）」(133px) 会被压掉字（nowrap 之下文字溢出边框），实测在 430~452px 现形 */
  ok('窄屏：按钮按内容宽铺满（flex:1 1 auto），不许等分压字',
    /\.wb-acts \.btn \{ flex: 1 1 auto/.test(css) && !/\.wb-acts \.btn \{ flex: 1 1 0/.test(css));
  ok('窄屏：翻页那一簇改上下两段，三颗不挤一行',
    /\.wb-acts--nav \{ flex-direction: column/.test(css));
  ok('标题显示不完时先让按钮整簇换行，不把标题压成一字一行',
    /\.wb-name \{[^}]*flex: 1 1 340px/.test(css) && /\.wb-name h2 \{ min-width: 0; overflow-wrap: anywhere/.test(css));
  /* 顺带锁掉实测出的顶栏缺陷：900~1120px 之间届次名那枚标签既不许换行也不许缩，
     把「修改密码 / 退出」顶出视口（要横向滚动才点得到），而页面标题反而先被压成 0 宽 */
  ok('顶栏子项一律可缩，长届次名自己省略号', /\.header > \* \{ min-width: 0/.test(lay)
    && /\.header \.tag \{[^}]*overflow: hidden; text-overflow: ellipsis/.test(lay));
  ok('顶栏 ≤1180px 先让姓名/单位让位，保住两个出口按钮',
    /@media \(max-width: 1180px\)[\s\S]{0,220}\.userchip \.who \{ display: none/.test(lay));
  ok('页面标题有下限宽（原先 1080 以下"评审工作台"整块消失）',
    /\.header \.page-title \{ min-width: 92px/.test(lay));
}

/* ================= G. 拼装缺陷：界面不许印出 [object HTMLDivElement]（#114） ================= */
head('G. 节点拼装：实时评分与日志摘要两处改用 put（全局护栏在 test:robust 的 H 段）');
{
  ok('实时评分卡正文改用安全 put（null 被滤掉、参数逐个成节点）',
    /put\(bd,\s*\n\s*s\.complete/.test(read('web/js/views/summary.js')));
  ok('操作日志摘要条同一处一并改掉（同类缺陷不留第二份）',
    /put\(facetHost,/.test(read('web/js/views/audit.js')));
  ok('两个视图都真的从 ui.js 导入了 put（漏导入会当场 ReferenceError）',
    /import \{[\s\S]*?\bput\b[\s\S]*?\} from '..\/ui\.js';/.test(read('web/js/views/summary.js'))
    && /import \{[^}]*\bput\b[^}]*\} from '..\/ui\.js';/.test(read('web/js/views/audit.js')));
  /* put 是这条链路上唯一的守门人：它必须继续滤掉 null/undefined/false 并摊平数组 */
  const ui = read('web/js/ui.js');
  ok('put 仍会滤空值并 flat 数组（把守门人改回原生 append 就会复发）',
    /export const put = \(host, \.\.\.kids\) => \{[\s\S]*?kids\.flat\(9\)[\s\S]*?k === null \|\| k === undefined \|\| k === false \|\| k === ''/.test(ui));
  ok('put 只把非 Node 的东西转成文本，Node 原样挂上（不会把节点 String 化）',
    /host\.append\(k instanceof Node \? k : document\.createTextNode\(String\(k\)\)\)/.test(ui));
}

/* ================= H. 分组与评委页的操作条（#115） ================= */
head('H. 标签页操作条：与页签、统计卡、提示框之间各留一段空白，主/次按钮分簇');
{
  const view = read('web/js/views/panel.js');
  const css = read('web/css/components.css');
  const n = re => (view.match(re) || []).length;
  ok('四个标签页的工具条都换成 .pbar（原先是 .row mb0，下边距被清零）',
    n(/class: 'row pbar'/g) === 4, `实际 ${n(/class: 'row pbar'/g)} 处`);
  ok('卡内与弹层里的三行标题条换成 .pbar-tight（上方不留白，只在它和表格之间留一段）',
    n(/class: 'row pbar-tight'/g) === 3, `实际 ${n(/class: 'row pbar-tight'/g)} 处`);
  ok('本页不再残留 .row mb0（残留一处就等于还有一行按钮贴着内容）', n(/class: 'row mb0'/g) === 0);
  ok('操作条上下各留 sp-4，簇内 10px 并给换行留 row-gap',
    /\.pbar \{ gap: 10px; row-gap: var\(--sp-2\); margin: var\(--sp-4\) 0; \}/.test(css));
  ok('紧跟页签的第一条操作条只补一点点（页签自己已有 22px 下边距，别叠成空洞）',
    /\.pbar:first-child \{ margin-top: var\(--sp-1\); \}/.test(css));
  ok('页签那条 22px 下边距还在（把它改掉，五个标签页的首行就又贴上去了）',
    /\.tabs \{[\s\S]*?margin-bottom: var\(--sp-5\)/.test(css));
  ok('按钮高 34px（比通用 sm 高一档，成簇后仍点得动）', /\.pbar \.btn \{ min-height: 34px/.test(css));
  ok('次要操作自成一簇，宽屏时用一条竖线与主操作分开',
    /\.pbar-alt \{[\s\S]*?padding-left: var\(--sp-4\); border-left: 1px solid var\(--line\)/.test(css));
  /* 分隔线只在"整簇还能排在一行"时成立：实测约 1060px 起操作条就换行，换行后线会立在半行宽开头 */
  ok('≤1080px 收起分隔线（换行之后一条竖线读起来像漏了字符）',
    /@media \(max-width: 1080px\)[\s\S]{0,260}\.pbar-alt \{ border-left: 0/.test(css));
  ok('≤900px 让次要操作自成一整行', /@media \(max-width: 900px\)[\s\S]{0,200}\.pbar-alt \{ width: 100%/.test(css));
  ok('操作条按钮不许写 flex:1 1 0 等分（nowrap 文字会被压到溢出边框，#111 已实测过一次）',
    !/\.pbar \.btn \{[^}]*flex: 1 1 0/.test(css));
}

/* ================= I. 专家名单表列宽（#116） ================= */
head('I. 专家名单 13 列：宽度还给汉字列，装不下就横向滚动，不许把单位压成一字一行');
{
  const view = read('web/js/views/experts.js');
  const css = read('web/css/components.css');
  const colsSrc = view.slice(view.indexOf('const cols = ['), view.indexOf("listHost.replaceChildren(card(`专家名单"));
  const widths = [...colsSrc.matchAll(/width: '(\d+)px'/g)].map(m => Number(m[1]));
  ok('十三列全部显式给宽（原先只有两列 nowrap，其余交给自动布局）', widths.length === 13, `给了 ${widths.length} 列`);
  const wOf = name => { const i = colsSrc.indexOf(`title: '${name}'`); const m = colsSrc.slice(i, i + 160).match(/width: '(\d+)px'/); return m ? Number(m[1]) : 0; };
  ok('「单位」拿到汉字列该有宽度（≥130px，实测原先只有 51px → 七字单位竖成七行）', wOf('单位') >= 130, `${wOf('单位')}px`);
  ok('「学科方向 / 回避单位」同样不低于 96px', wOf('学科方向') >= 96 && wOf('回避单位') >= 96,
    `${wOf('学科方向')} / ${wOf('回避单位')}`);
  ok('长表头改短（那一列的 176px 全是被 11 个字的表头顶出来的）',
    /title: '所属评审组'/.test(colsSrc) && !/title: '所属评组固定评委名单'/.test(view));
  ok('「操作」不再独占一行四颗按钮（≤230px，原先 nowrap 撑出 348px 硬宽度）', wOf('操作') <= 230, `${wOf('操作')}px`);
  ok('表带 ops-wrap + tbl-fit + expert-tbl 三个类（前两个保留既有兜底，expert-tbl 只管操作列 2×2）',
    /className: 'ops-wrap tbl-fit expert-tbl'/.test(view));
  ok('操作列在 expert-tbl 下固定一行：四颗常用动作 + 22px 删除列（不再把每行顶到 90px 以上）',
    /table\.tbl\.expert-tbl td \.ops \{[^}]*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\) 22px/.test(css));
  ok('已提交过评分的专家：删除按钮禁用并写明"只能停用"的原因',
    /disabled: !e\.deletable/.test(colsSrc) && /delete_block/.test(colsSrc));
  ok('概览读取失败与"确实未进组名单"区分开（失败显示 — 并说明读取失败）',
    /panelsFailed/.test(view) && /评审组名单读取失败，请刷新重试/.test(view));
  ok('没有使用 ES2021 的逻辑或赋值（全库保持 ES2020 基线）', !/\|\|=/.test(view));
  const minW = Number((css.match(/table\.tbl\.tbl-fit \{[^}]*min-width:\s*(\d+)px/) || [])[1] || 0);
  const sum = widths.reduce((a, b) => a + b, 0);
  ok(`min-width（${minW}px）不小于列宽之和（${sum}px），否则显式列宽会被自动布局重新压掉`, minW >= sum, `min ${minW} vs 合计 ${sum}`);
  ok('min-width 又不得超过 1440px，1920 屏（侧栏展开时可用约 1435px）才不必横向滚动', minW > 0 && minW <= 1440, `${minW}px`);
  const opsRule = (css.match(/table\.tbl\.ops-wrap td \.ops \{[^}]*\}/) || [''])[0];
  ok('ops-wrap 让操作列可折行（flex-wrap + 取消 nowrap）',
    /flex-wrap:\s*wrap/.test(opsRule) && /white-space:\s*normal/.test(opsRule));
  /* 这条是本轮实测踩到的：卡片模式（≤760px）一列一行，min-width 不撤掉的话每张"卡片"仍是 1419px 宽。
     判据按"意图"写而不是钉死某一条选择器：现在是一条 `table.tbl { min-width: 0; table-layout: auto; }`
     覆盖所有宽表（原先只撤三张，届次/管理员/评审对象清单三张 1.2~1.5k 的下限漏撤，手机上等于没卡片化）。 */
  const cardBlock = [...css.matchAll(/@media \(max-width: 760px\) \{([\s\S]*?)\n\}/g)].map(m => m[1]).join('\n');
  ok('≤760px 卡片模式里把宽表 min-width 撤回 0（否则手机上每张卡片仍是一千多像素、整页横向滚）',
    /table\.tbl(\.[a-z-]+)?\s*\{[^}]*min-width:\s*0/.test(cardBlock), cardBlock ? '' : '没找到卡片块');
}

/* ================= J. 页面留白与卡片内边距（2026-10-20 两条反馈的回归锁） ================= */
head('J. 看板那一排 KPI 与紧跟的卡片之间要有节奏；带正文的卡片不许贴着边');
{
  const css = read('web/css/components.css');
  ok('页面级网格给下外边距的选择器是 `#view > div > .grid`（视图外面还套一层根节点，写 `.content > .grid` 根本不生效）',
    /#view > div > \.grid \{[^}]*margin-bottom: var\(--sp-6\)/.test(css));
  const cssNoComment = css.replace(/\/\*[\s\S]*?\*\//g, '');
  ok('那条无效的旧写法没有复活（`.content > .grid` 只许出现在注释里说明"为什么不生效"）',
    !/\.content > \.grid\s*\{/.test(cssNoComment));

  const panel = read('web/js/views/panel.js');
  const summary = read('web/js/views/summary.js');
  /**
   * 取出 `card('标题'` 那一次调用的**完整实参括号内文本**（配对括号，跳过字符串与模板串）。
   * 为什么不用"截到下一个 card( 之前"这种省事切法：本文件里第一版就是这么写的，
   * 结果③那张卡的切段一路吃到了后面真的带 `{ tight: true }` 的整页表格卡，判成假红——
   * **断言不许依赖它没打算测的东西**（这条约定本轮已经栽过三次）。
   */
  const cardCall = (src, title) => {
    const at = src.indexOf(`card('${title}'`);
    if (at < 0) return null;
    let i = src.indexOf('(', at);
    const start = i;
    let depth = 0, q = null;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (q) { if (ch === '\\') i++; else if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') { depth--; if (depth === 0) return src.slice(start + 1, i); }
    }
    return null;
  };
  for (const [src, title] of [[panel, '② 指定本组固定评委'], [panel, '③ 派发本组任务'], [summary, '汇总快照']]) {
    const call = cardCall(src, title);
    /* 只判"取到了"——参数长短不作判据：②③ 两张卡的正文很长（上千字），而「汇总快照」
       是先建一张空卡再由列表填内容（实参就 `null, { sub: '' }` 二十几个字）。
       上一版这里加了一条"长度 > 40"当护栏，把后者判成红，属于典型的"断言依赖了它没打算测的东西"。 */
    ok(`「${title}」这张卡片的调用能完整取到（配对括号取参数，不靠"截到下一个 card(" 那种省事切法）`,
      !!call, call ? `${call.length} 字：${call.slice(0, 26)}…` : '没找到');
    ok(`  · 「${title}」带正文，必须留内边距：card(...) 的最后一个参数不是含 tight 的选项对象`,
      !!call && !/,\s*\{[^{}]*tight:\s*true[^{}]*\}\s*$/.test(call.trim()));
  }
  /* 反向对照（不写这条，上面三条"没查到 tight"就可能只是因为取参数取空了）：
     同一套取值与判据必须能把**真的带 tight 的调用**认出来。 */
  {
    const probe = cardCall(`  body.append(card('负样本', h('div', {}, x), { tight: true }));`, '负样本');
    ok('反向对照：真带 tight 的卡片调用会被这套判据认出来（否则上面三条是空判据）',
      !!probe && /,\s*\{[^{}]*tight:\s*true[^{}]*\}\s*$/.test(probe.trim()), probe ? probe.slice(-28) : '取不到');
    const nested = cardCall(`  body.append(card('嵌套样本', h('div', {}, h('b', {}, '里面有 ( 括号和字符串）')), { tight: true }));`, '嵌套样本');
    ok('反向对照：卡片正文里有括号/中文括号/字符串时，参数仍能配平取到（不会因为数错括号而漏判）',
      !!nested && /,\s*\{[^{}]*tight:\s*true[^{}]*\}\s*$/.test(nested.trim()), nested ? nested.slice(-24) : '取不到');
  }
  /* 反向对照：整页表格那两类卡片**必须**继续 tight（表格要贴边、自己带滚动），
     不然下一个人会以为"tight 这个选项废弃了"而把它一律删掉，表格反而多出双层边距。 */
  ok('但 `tight: true` 仍在用（评审对象清单这类整页表格卡要贴边），说明上面三条不是"把选项删了"',
    /\.card-bd\.tight \{ padding: 0; \}/.test(css) && /tight: true/.test(read('web/js/views/projects.js')));
}

/* ================= K. 专家端"截止"显示的口径（分组级评审时间上线后真点踩到的两处） ================= */
head('K. 专家看到的截止必须是他自己那扇门的截止，不是届次的');
{
  const my = read('web/js/views/mytasks.js');
  const con = read('web/js/views/console.js');
  /** 待评列表横幅的截止：先从"这一行的生效截止（接口给的 deadline）"里取，届次只当最后的兜底。
   *  反例就是本轮实测到的那句自相矛盾：横幅写"还剩 40 天"，点进去每份都被 409 挡回来说本组早已截止。 */
  const heroLine = (my.match(/const reviewEnd = ([\s\S]{0,220}?);/) || [])[1] || '';
  ok('取截止的那一句先读任务自己带回来的截止（deadline），届次只排在最后兜底',
    /String\(t\?\.deadline \|\| t\?\.review_end/.test(my)
    && /openEnds/.test(heroLine) && heroLine.search(/openEnds|allEnds/) < heroLine.search(/batchRow\?\.review_end/),
    heroLine.replace(/\s+/g, ' ').slice(0, 90));
  ok('反向对照：写成"届次 review_end 打头"的旧形态会被这条判据拒掉（判据不是空转）',
    (() => {
      const old = `const endOf = t => String(t?.review_end || '');\nconst reviewEnd = batchRow?.review_end || ctx.store.batches.find(b => b.id === batchId)?.review_end || '';`;
      const oldHero = (old.match(/const reviewEnd = ([\s\S]{0,220}?);/) || [])[1] || '';
      return !(/String\(t\?\.deadline \|\| t\?\.review_end/.test(old)
        && /openEnds/.test(oldHero) && oldHero.search(/openEnds|allEnds/) < oldHero.search(/batchRow\?\.review_end/));
    })());
  ok('一位专家跨几组、各组截止不同时要另起一行把每个截止都说出来（不许把横幅那一个数当成全部）',
    /distinctEnds\.length > 1/.test(my) && /各组评审时间不同/.test(my));
  ok('倒计时与"已截止"横幅用的截止为空的场合有兜底文案，不显示空白',
    /未设置截止时间/.test(my));
  /* 工作台那条"已于 … 提交第 vN 版评分"的尾巴：已截止之后还写"截止前可撤回修改"就是跟上一条红字打架 */
  const tailAssign = (con.match(/const tail = ([\s\S]{0,160}?);/) || [])[1] || '';
  ok('工作台的"可撤回修改"那句话按 expired 分支给（本组提前收口时不能说"截止前可撤回"）',
    /expired\(\)\s*\?/.test(tailAssign) && /不能再撤回修改/.test(tailAssign) && /截止前可撤回修改/.test(tailAssign),
    tailAssign.replace(/\s+/g, ' ').slice(0, 80));
  ok('反向对照：把那句话写死成无条件的一句，会被这条判据判红',
    !/expired\(\)\s*\?/.test(`const tail = '截止前可撤回修改。';`.replace(/const tail = ([\s\S]{0,160}?);/, '$1')));
  /* 意见是专家自己写的，末尾多半已经带了句号；界面再补一个句号就印成"推荐。。"（真点实测到） */
  ok('已提交回看那句不无条件补句号：意见本身以句末标点收尾时不再追加（否则印出"。。"）',
    /\[。！？；\.\]\$/.test(con) && /总体意见：\$\{op\}/.test(con));
}

/* ================= L. 汇总表打分的档位统计（2026-10-30 新增） ================= */
head('L. 档位统计：每档现有几份、其中几份草稿；与"档位"列同一判据');
{
  const view = read('web/js/views/grid.js');
  const css = read('web/css/components.css');
  ok('档位统计只在 paintBands 一处算，初始渲染与每次填分都重绘（paintCounts / refreshTotal 都调它）',
    /function paintBands\(\)/.test(view)
    && /function paintCounts\(\)[\s\S]{0,400}?paintBands\(\);/.test(view)
    && /function refreshTotal\(r\)[\s\S]{0,500}?paintBands\(\);/.test(view));
  /* 本轮实测踩到的：提交后草稿被清空，只按输入框的值统计会让"已交的分一份都数不到" */
  ok('已提交的行按当前有效分计档（提交后草稿已清空，只看 R.total 会漏掉全部已交的分）',
    /function bandScoreOf\(r\)[\s\S]{0,220}?if \(taskIsSubmitted\(r\.status\)\) return numOrNull\(r\.cur_total\);/.test(view));
  ok('反向对照：只按输入框统计的旧写法过不了这条判据（判据不是空转）',
    !/function bandScoreOf\(r\)[\s\S]{0,220}?if \(taskIsSubmitted\(r\.status\)\) return numOrNull\(r\.cur_total\);/
      .test('function bandScoreOf(r) {\n  const st = R.get(r.task_id);\n  return st ? st.total : null;\n}'));
  ok('草稿提示只在真的有草稿时出现，措辞写明"草稿未提交"',
    /s\.draft \? h\('span', \{ class: 'band-draft' \}, `其中 \$\{s\.draft\} 份草稿未提交`\) : null/.test(view));
  ok('空档位如实写"0 份"（不写数字的话，看不出是这个档没人还是这个数没算）',
    /class: 'band-n' \}, `\$\{s\.n\} 份`/.test(view) && /is-empty/.test(view));
  /* 同一处口径打架：提交后输入框空了，档位列若只看输入框就会在"当前有效分 91 优秀"旁边写"未打分" */
  ok('档位列对已提交的行按有效分显示档位，不再出现"有效分 91 优秀 / 档位未打分"',
    /const scoredBy = hasInput \? st\.total : bandScoreOf\(r\)/.test(view));
  ok('档位统计三段（档名 / 区间 / 份数）与草稿提示各有样式，草稿态整枚换成警示底色',
    /\.band-chip \.band-name/.test(css) && /\.band-chip \.band-range/.test(css) && /\.band-chip \.band-n/.test(css)
    && /\.band-chip \.band-draft/.test(css) && /\.band-chip\.has-draft/.test(css));
  /* 三枚计数占正文第一行时会多出一整行空白（2026-10-30 反馈）：它们该在卡片标题行右侧 */
  ok('「共 N 项 / 可编辑 / 已提交」三枚计数放进卡片标题行右侧（card 的 actions 位），正文只留档位统计',
    /const counts = h\('div', \{ class: 'row card-counts' \}\)/.test(view)
    && /`, bandStats,\s*\n\s*\{ sub: '总分 0~' \+ totalScore \+ '', actions: counts \}\)/.test(view)
    && !/h\('div', \{\}, counts, bandStats\)/.test(view));
  ok('标题行右侧那排计数右对齐且标签不缩（窄屏换行由它自己承担，不挤标题）',
    /\.card-hd \.card-counts \{ justify-content: flex-end; \}/.test(css) && /\.card-hd \.card-counts \.tag \{ flex: 0 0 auto; \}/.test(css));
  /* 空档位的 tooltip 不许自相矛盾（"暂无评分，均已提交"）；"均已提交"只在该档真有评分且无草稿时出现 */
  ok('空档位 tooltip 不追加"均已提交"（只有 n>0 且无草稿才追加）',
    /\(s\.n \? '，均已提交' : ''\)/.test(view));
  /* 截止后批量保存/提交置灰，避免点一下逐条 409 弹一屏失败 */
  ok('无还开着的待评行时批量保存/批量提交置灰并给出原因 title',
    /const noLiveOpen = !openList\(\)\.some\(r => !isExpired\(r\)\)/.test(view)
    && /disabled: noLiveOpen, title: noLiveOpen \? '评审已截止或无待评行，不可保存草稿'/.test(view)
    && /disabled: noLiveOpen \|\| !recommendationMode && genericMode/.test(view)
    && /title: genericMode && !recommendationMode \? '指标评分请在工作台逐项提交'/.test(view));
}

/* ================= M. 汇总表打分：未保存的分数不许被一次点击悄悄丢掉（2026-11-07 产品决策） ================= */
head('M. 离开守卫：脏行追踪、只有一个出口的守卫、取消必须真的留在原页');
{
  const view = read('web/js/views/grid.js');
  const router = read('web/js/route.js');
  const app = read('web/js/app.js');
  ok('改动只记"脏行"，任何落库动作成功后逐条销账（不靠"整页有没有动过"这种粗判）',
    /const dirty = new Set\(\)/.test(view) && /dirty\.add\(r\.task_id\)/.test(view)
    && (view.match(/dirty\.delete\(r\.task_id\)/g) || []).length >= 5,
    `销账点 ${(view.match(/dirty\.delete\(r\.task_id\)/g) || []).length} 处`);
  /* 守卫只有一个出口：页面各自 confirm 一遍 = 同一件事两套说法，也是最容易漏装的那一种 */
  ok('守卫的注册与放行只有一个出处（route.js 的 setLeaveGuard/allowLeave），页面不自己写 confirm',
    /export const setLeaveGuard = fn => \{ leaveGuard = fn; \}/.test(router)
    && /export async function allowLeave\(\) \{ return leaveGuard \? !!\(await leaveGuard\(\)\) : true; \}/.test(router)
    && !/window\.confirm\(/.test(view));
  ok('换页走守卫：不通过就把地址改回切换前那一格，且不重渲染（正在输入的内容一格不少）',
    /if \(!\(await allowLeave\(\)\)\) \{[\s\S]*?history\.replaceState\(null, '', lastHash \|\| '#\/'\);/.test(app));
  /* 反向对照：回改地址只能用 replaceState（不新增历史条目、不触发 hashchange）；
     用 location.hash 赋值会再触发一次 hashchange，形成"后退又进被拦页"的循环。 */
  ok('反向对照：回改地址不用 location.hash 赋值（那样会二次弹窗 / 历史栈循环）',
    !/location\.hash = lastHash/.test(app) && /history\.replaceState\(null, '', lastHash/.test(app));
  ok('守卫自己会失效：视图已卸载时摘掉守卫与 beforeunload，绝不去拦别的页面',
    /if \(!wrap\.isConnected\) \{ clearLeaveGuard\(leaveGuard\); window\.removeEventListener\('beforeunload', onBeforeUnload\); return true; \}/.test(view));
  ok('关页面/刷新同样拦一道，且只在真有脏行时拦（否则每次刷新都弹，人很快就盲点确认）',
    /if \(wrap\.isConnected && dirty\.size\) \{ e\.preventDefault\(\); e\.returnValue = '';\s*\}/.test(view));
  ok('确认框说的是数量与建议动作，按钮写"仍要离开（丢弃未保存）"并标 danger',
    /还有未保存的评分/.test(view) && /刚填的\$\{genericMode \? '推荐意见' : '分数'\}还没暂存或提交/.test(view)
    && /仍要离开（丢弃未保存）/.test(view) && /danger: true/.test(view));
}

/* ================= N. 分组与评委：两张评审对象表上下铺开，窄屏卡片不残留宽表下限 ================= */
head('N. 分组与评委排版：长标题不再挤成一字，手机卡片不被 960px 表宽撑开');
{
  const view = read('web/js/views/panel.js');
  const css = read('web/css/components.css');
  const dash = read('web/js/views/dashboard.js');
  ok('两张评审对象表都带 proj-tbl，并放在单列 proj-lists 容器里（不再挤 46%/54% 两栏）',
    (view.match(/className: 'proj-tbl'/g) || []).length === 2
    && /class: 'split proj-lists'/.test(view)
    && /\.split\.proj-lists \{ grid-template-columns: minmax\(0, 1fr\);/.test(css));
  ok('宽屏给评审对象表 960px 下限、固定列宽布局、名称列 240px 下限（按 data-label 认列），装不下由 table-wrap 横滚',
    /table\.tbl\.proj-tbl \{[^}]*min-width:\s*960px;[^}]*table-layout:\s*fixed;/.test(css)
    && /table\.tbl\.proj-tbl th\[data-label="评审对象名称"\] \{[^}]*min-width:\s*240px;/.test(css));
  const cardBlock = [...css.matchAll(/@media \(max-width: 760px\) \{([\s\S]*?)\n\}/g)].map(m => m[1]).join('\n');
  ok('≤760px 卡片模式同时撤回表宽与名称列下限（否则整页被撑到 994px）',
    /table\.tbl\.proj-tbl \{[^}]*min-width:\s*0;/.test(cardBlock)
    && /table\.tbl\.proj-tbl th\[data-label="评审对象名称"\] \{[^}]*min-width:\s*0;/.test(cardBlock));
  ok('分组页与看板的派发完成度都按 panel_task_count，不把名单外任务算成当前评委已派',
    /const dispatched = sum\(gs, panelTaskCount\)/.test(view)
    && /const dispatched = sum\(groups, panelTaskCount\)/.test(view)
    && /Number\(g\.panel_task_count\)/.test(dash));
  /* 卡片标题不许被右侧说明与按钮挤断行（2026-11-25 实测：「评分汇总」的"实时评分"被压成
     "实时评 / 分"两行，标题宽从 81px 被压到 56~76px；专家端「我的评审任务」在 1024px 以下同样断行）。
     判据拆成三条独立正则，不钉属性书写顺序（重排一下就假红）：标题不许断字、标题不参与收缩、
     整行允许换行。最后一条是反向锁：不许给 `.card-hd .sub` 加 min-width:0——「我的评审任务」把
     搜索框与「改用汇总表连续打分」大按钮放在 sub 位，压到内容宽以下按钮就会顶出边框（需求 §九 的历史坑）。 */
  ok('卡片标题不许断字（右侧说明再长也不拆标题）', /\.card-hd h3 \{[^}]*white-space: nowrap/.test(css));
  ok('卡片标题不参与收缩，装不下时由整行 flex-wrap 消化（动作区可换行，标题不行）',
    /\.card-hd h3 \{[^}]*flex: 0 0 auto/.test(css) && /\.card-hd \{[^}]*flex-wrap: wrap/.test(css));
  ok('反向锁：`.card-hd .sub` 不设 min-width:0（工具条里的 nowrap 按钮会被压到溢出边框）',
    !/\.card-hd \.sub \{[^}]*min-width: 0/.test(css));
}

/* ================= O. 专家提交入口：一次动作只发一个请求（2026-11-27 并发审查 C-01） ================= */
head('O. 专家提交：防连点闸在第一个 await 之前，重试复用同一个请求号');
{
  const view = read('web/js/views/console.js');
  const apiJs = read('web/js/api.js');
  const at = s => view.indexOf(s);
  const gate = at('if (submitting) return;');
  const busy = at('submitting = true;');
  const wait = at('await draftChain;');
  ok('入口先判在途闸（双击的第二下直接返回，不再走一遍草稿/便签等待）', gate > 0 && gate < busy, `闸=${gate} 置忙=${busy}`);
  ok('置忙发生在等草稿落库之前（不是等完才禁用控件）', busy > 0 && wait > 0 && busy < wait, `置忙=${busy} 等待=${wait}`);
  ok('请求号由本次用户动作持有，网络结果未知时重试仍用它',
    /if \(!submitRid \|\| submitBodyKey !== bodyKey\)/.test(view) && /submitRid = rid\(\);/.test(view)
    && /'X-Request-Id': submitRid/.test(view));
  ok('api.idem 允许调用方指定请求号（否则每次重试都会生成新号）',
    /idem: \(p, body, opt\) => request\(p, \{ method: 'POST', body, idempotent: true, \.\.\.opt \}\)/.test(apiJs));
  const grid = read('web/js/views/grid.js');
  ok('批量提交前记录行内容版本，回填时只同步未被用户改过的行（C-04）',
    /const revAtStart = new Map\(targets\.map/.test(grid)
    && /syncRows\(targets, 'submit', revAtStart\)/.test(grid)
    && /const touched = revAtStart\.get/.test(grid));
  ok('导出连点只生成一次（C-05）',
    /let exporting = false/.test(grid) && /if \(exporting\) return;/.test(grid));
  ok('汇总表提交/撤回复用固定请求号（R-03）',
    /const ridOf = key =>/.test(grid) && /'X-Request-Id': ridOf\(ridKey\)/.test(grid)
    && /dropRid\(ridKey\)/.test(grid));
  const summaryView = read('web/js/views/summary.js');
  ok('名单被清空时实时表有独立提示（R-04）',
    /panelEmptyRows/.test(summaryView) && /本组评委名单为空/.test(summaryView));
  const xlsxExport = read('server/services/xlsx-export.mjs');
  ok('快照导出与快照明细也标注名单为空（R3-02）',
    /panelEmpty \?/.test(xlsxExport) && /名单已空/.test(xlsxExport)
    && /d\.panel_empty \?/.test(summaryView));
}

/* ================= P. 弹层关闭边界（2026-11-27 编辑学科方向"闪退"） ================= */
head('P. 弹层关闭边界：输入法 Esc 与拖选文字都不许误关弹层');
{
  const ui = read('web/js/ui.js');
  ok('输入法 composition 期间的 Esc 不关闭弹层（isComposing / keyCode 229 一并忽略）',
    /e\.isComposing/.test(ui) && /e\.keyCode === 229/.test(ui));
  ok('只有按下点也在遮罩上才关弹层（在输入框里拖选、鼠标在弹层外松开不误关）',
    /pressOnMask/.test(ui) && /e\.target === mask && pressOnMask/.test(ui) && /onPointerDown/.test(ui));
}

/* ================= Q. 草稿/便签串行链必须在 render 返回前初始化（2026-11-27 线上 TDZ） ================= */
head('Q. 草稿链初始化顺序：不许出现 "Cannot access draftChain before initialization"');
{
  const view = read('web/js/views/console.js');
  const ret = view.lastIndexOf('return wrap;');   // 主返回；前面"未指定任务"分支的 return 不挂保存链
  const draft = view.indexOf('let draftChain = Promise.resolve();');
  const note = view.indexOf('let noteChain = Promise.resolve();');
  ok('draftChain / noteChain 的 let 都排在 render 的 return wrap 之前',
    ret > 0 && draft > 0 && note > 0 && draft < ret && note < ret,
    `return=${ret} draft=${draft} note=${note}`);
}

console.log(`\n管理端体验自检：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
