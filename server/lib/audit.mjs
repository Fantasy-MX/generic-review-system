import fs from 'node:fs';
import path from 'node:path';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { newId, nowStr, js } from './util.mjs';

/**
 * 留痕动作与对象的中文说明。放在"动作产生"的这一侧而不是界面里：
 * 以前 audit.js / dashboard.js / projects.js 各抄一份且措辞已经开始分叉，
 * 新增一个动作就有一个页面显示原始 key。界面统一走 /api/meta/domain 取这份，本地只留兜底。
 * 约定：键与 audit({action}) 里写的字符串逐字一致，只增不删（历史日志要能一直解释得通）。
 */
export const AUDIT_ACTION_LABELS = {
  'auth.login': '登录成功', 'auth.login_fail': '登录失败', 'auth.logout': '退出登录', 'auth.change_password': '修改密码',
  'auth.password_expired': '口令到期需更换',
  /**
   * 有身份的账号被拦下来的写操作（403）。只记 403 且只记写方法，理由见 lib/http.mjs 的 `h()`：
   * 等保要能回答"谁试过改什么没改成"，而 401 与读接口被拒都不该进这张表（前者无凭据可刷、后者是常态）。
   */
  'access.denied': '被拦下的写操作',
  'batch.create': '新建届次', 'batch.auto_status': '阶段自动推进', 'batch.update': '修改届次信息', 'batch.status': '推进届次状态', 'batch.params_update': '调整届次参数', 'batch.delete': '删除届次',
  'batch.managers_update': '设置届次管辖管理员',
  'admin.create': '新建部门管理员', 'admin.update': '修改部门管理员', 'admin.reset_password': '重置部门管理员口令', 'admin.credential_view': '查看部门管理员初始口令',
  'review_type.create': '新建评审类型', 'review_type.version_create': '新建评审类型版本', 'review_type.version_update': '修改评审类型版本', 'review_type.publish': '发布评审类型版本',
  'workflow.transition': '推进或回退评审阶段', 'workflow.decision': '记录阶段业务决策',
  'template.create': '新建评分表', 'template.update': '修改评分表', 'template.activate': '启用评分表',
  'project.create': '手工新建评审对象', 'project.update': '修改基本信息',
  'project.status': '变更评审对象状态', 'project.delete': '删除评审对象',
  'project.import': '导入评审对象汇总表', 'project.import_configured': '按评审类型配置导入', 'project.import_materials': '导入材料包（只挂材料）', 'project.import_package': '导入评审材料包（表+材料）',
  'group.create': '新建评审组', 'group.update': '修改评审组', 'group.delete': '删除评审组',
  'group.assign_projects': '评审对象归组', 'group.move_project': '跨组调剂', 'group.reorder': '调整组内序号', 'group.reorder_groups': '调整组顺序', 'group.import_panel': '导入建组·评委·派发',
  'group.withdraw': '撤回未分组', 'assign.recall': '收回未评分任务',
  'expert.create': '新建专家账号', 'expert.batch_create': '批量建专家账号', 'expert.update': '修改专家资料', 'expert.delete': '删除专家账号',
  'expert.status': '变更专家账号状态', 'expert.reset_password': '重置专家口令', 'expert.view_credential': '查看专家初始口令',
  'assign.panel_set': '设置本组固定评委名单', 'assign.group_sync': '派发本组任务', 'assign.by_group': '一键按组派发全部',
  'assign.gap_accept': '接受回避缺口（确认不补派）',
  'assign.manual': '管理员指定分配', 'assign.one': '个别补派评委', 'assign.replace': '中途替换评委',
  'material.create': '新增材料条目', 'material.attach_preview': '挂载 PDF 预览文件', 'material.upload_version': '上传材料新版本',
  'material.revert': '恢复历史版本', 'material.remove': '移除材料',
  // 材料防泄露的取证半边：水印在纸上，这两条在服务端日志里（需求 §8.1，2026-11-07 定的口径）
  'material.preview_open': '打开材料预览（签发取流票据）', 'material.stream_full': '完整取走材料字节',
  'review.submit': '专家提交整体总分', 'review.grid_submit': '汇总表批量提交总分', 'review.withdraw': '专家撤回评分',
  'summary.run': '生成汇总快照', 'summary.lock': '锁定快照', 'summary.unlock': '解锁快照',
  'upload.create': '建立分片上传会话', 'upload.complete': '合并上传分片', 'upload.abort': '放弃上传会话',
  'import.plan': '解析导入计划', 'import.advance': '分批导入材料', 'import.finish': '导入收尾', 'import.cancel': '放弃导入批次', 'import.job_retry': '重试失败条目',
  'import.overwrite': '确认包内同名文件的覆盖方式',
  'backup.create': '生成系统备份', 'backup.auto': '每日定时备份', 'backup.verify': '校验备份完整性', 'backup.download': '下载备份到本地',
  'backup.delete': '删除备份', 'backup.pin': '固定备份', 'backup.unpin': '取消固定备份',
  'backup.plan_update': '修改备份计划', 'backup.restore': '按备份回退系统数据', 'backup.restore_rolled_back': '回退失败已自动退回原状',
  'backup.run_now': '立即执行一次定时备份',
  'dashboard.remind': '发送催办',
  'reminder.plan_add': '新增定时提醒',
  'reminder.plan_remove': '删除定时提醒',
  'reminder.plan_toggle': '启停定时提醒',
  'reminder.auto_send': '定时提醒自动发送',
  'export.projects': '导出评审对象清单', 'export.my_projects': '导出本人待评清单', 'export.score_matrix': '导出评审对象×专家得分表',
  'export.live_scores': '导出实时评分过程稿', 'export.final': '一键导出评审结果', 'export.ranking': '导出排名表',
  'export.detail': '导出评分明细（每位专家总分与总体意见）', 'export.progress': '导出评审进度', 'export.audit': '导出操作日志',
  'export.material_pack': '导出评审材料包', 'export.project_pack': '导出单个评审对象材料包',
  /**
   * 以下键已经不再产生，但历史日志行里存的是 key 不是中文，删掉就等于让老日志露出英文原文。
   * 字典"只增不删"的具体含义就在这儿：停用动作保留说明并标注停用，改天回看某一届的日志才看得懂。
   */
  'assign.auto': '按组自动派发（已并入一键派发）', 'assign.fill': '补齐分配（已停用）', 'assign.claim': '专家认领任务（已停用）',
  'review.draft': '暂存总分与总体意见草稿（已并入草稿保存）',
  'summary.precheck': '汇总前校验（已并入试算）', 'summary.dry_run': '试算汇总（已并入生成快照）',
  'project.sections_update': '保存主材料正文（四章节已不再入库，正文只在主材料 PDF 里读）',
  'seed.bootstrap': '初始化演示数据', 'system.bootstrap': '首次运行初始化系统',
};

/**
 * 已停用的动作键：代码里不会再产生，但历史日志行存的是 key，标签必须一直留着。
 * 单列出来是为了让自检脚本能区分"有据可查的历史动作"和"凭空多写、其实没人用的标签"。
 */
export const LEGACY_AUDIT_ACTIONS = new Set([
  'assign.auto', 'assign.fill', 'assign.claim', 'review.draft', 'summary.precheck', 'summary.dry_run',
  'project.sections_update',
]);

export const AUDIT_OBJECT_LABELS = {
  account: '账号', batch: '届次', score_template: '评分表', score_indicator: '评分参考维度',
  review_type: '评审类型', review_type_version: '评审类型版本', batch_stage: '评审阶段', stage_decision: '阶段决策',
  project: '评审对象', review_group: '评审组', assign_task: '评审任务', review_sheet: '评分单',
  material: '评审材料', material_version: '材料版本', summary_snapshot: '汇总快照', reminder: '催办提醒',
  upload_session: '上传会话', import_job: '导入作业', import_job_item: '导入条目',
  backup: '备份', backup_plan: '备份计划', restore_job: '回退作业',
  /* 回避缺口与定时提醒计划都是"要有人对结果负责"的对象，日志里必须说得出是什么东西 */
  assign_gap: '回避缺口', reminder_plan: '提醒计划',
  export: '导出', system: '系统', api: '接口',
};

/**
 * 日志"说人话"：管理员看日志要的是"谁把什么做成了什么"，不是 detail 里的键值对。
 *
 * 两层做法：
 *   ① 高频动作用整句模板（导入、派发、提交、催办…），语序自然、数字都在句子里；
 *   ② 其余动作走通用句式「动作 · 对象「名称」 · 改了哪些东西」，
 *      detail 的键名一律翻成中文（没登记过的键原样留着，至少看得懂值）。
 * 放在服务端而不是界面里：日志导出与管理端读的是同一句话，两边不会各翻一版。
 */
export const AUDIT_DETAIL_LABELS = {
  assigned: '已派发', skipped: '跳过', recalled: '已收回', tasks_recalled: '收回任务', added: '新增', removed: '移除',
  rejected: '被拒名单', imported: '已导入', failed: '失败', done: '成功', total_rows: '表内行数', matched_columns: '识别列数',
  pending_materials: '待补材料条目', created: '新建', deleted: '删除', count: '数量', from: '原状态', to: '改为',
  reason: '原因', file: '文件', filename: '文件', fields: '改动字段', changed: '变更项', locked: '是否锁定',
  revealed: '已查看', ver_no: '版本号', total: '总分', grade: '档位', origin: '提交性质', warnings: '提示数',
  bytes: '字节', size_bytes: '字节', keep: '保留份数', enabled: '启用', at_time: '时间点', content: '内容',
  status: '结果', message: '说明', accepted: '确认不补派', note: '备注', attached: '已挂接', unchanged: '内容未变',
  replaced: '已同名覆盖', declined: '保留库中当前版', processed: '已处理', applied: '已应用', restored: '已恢复',
  materials_restored: '恢复材料份数', pre_restore_backup_id: '回退前备份', job_id: '作业号', scope: '范围',
  include_materials: '含材料', verify: '完整性校验', pruned: '按保留策略清理', project_ids: '评审对象数', expert_ids: '评委数',
  stage_id: '阶段', outcome: '决策结果', decision_reason: '决策理由',
  login_name: '登录账号', source: '口令来源', kind: '材料类型', change_type: '变更性质', force: '是否强制',
  code: '编号', level: '级别', key: '参数', mode: '处理方式', file_overwrite: '同名文件处理', overwrite: '已有评审对象处理',
  recall_confirmed: '确认收回任务', was_sent: '此前已发出', sent_to: '发给人数', sent: '已发送', groups_created: '新建组',
  groups_failed: '失败组', will_replace: '将覆盖文件', will_keep: '评审中不改动', needs_material_ack: '缺材料需承认',
  rows: '行数', cols: '列数', limit: '上限', added_ids: '新增', removed_ids: '移出', ids: '条数',
  need_ack: '需确认', acknowledged: '已确认提示', reset: '已重置', to_status: '改为', from_status: '原状态',
  /* 下面这些是真实日志里出现过的键：漏一个就在摘要里露一个英文 key（浏览器点验时抓到的正是这类） */
  folders_total: '文件夹数', versions_added: '新增版本', replaced_in_place: '同名覆盖', kept_untouched: '保持原样',
  recheck_tasks: '触发重评', unmatched_folders: '未匹配文件夹', projects_total: '评审对象数', versions: '版本数',
  needs_confirm: '待确认', supplemented_rows: '补挂材料行', missing_files: '缺文件数', overwrite_mode: '覆盖方式',
  overwrite_ids: '逐条覆盖', indicators: '参考维度数', params_applied: '落库参数数', size_bytes: '字节',
  issue_fields: '问题字段', dry_run: '试运行', seq_no: '第几次', strategy: '策略', cfg: '配置', group_id: '评审组',
  progress: '进度', notice: '说明', expert_id: '专家', groups_total: '评审组数', groups_ok: '达标的组',
  projects_added: '归组新增', projects_moved: '换组', projects_kept: '原本就在本组', tasks_assigned: '派出任务',
  tasks_recalled_by_move: '换组收回', tasks_recalled: '收回任务', tasks_recalled_scored: '收回已交分任务',
  tasks_skipped: '跳过任务', kept_scored: '保留的已交分任务', label: '备注', min_projects: '评审对象数下限',
  max_projects: '评审对象数上限', discipline: '学科方向', name: '名称', task_ids: '任务数', groups: '评审组',
  /* 交叉复核补登记：这些键在代码里真的会写进 detail，漏一个日志摘要就露一个英文 key。 */
  department_name: '所属部门', role: '角色', task_id: '任务号', files: '文件数', materials: '含材料份数',
  restored_at: '回退完成时间', review_type: '评审类型', auto_hold: '自动挂起', response_mode: '评分方式',
  account_ids: '涉及账号', usage: '口令使用情况', demoted_projects: '状态退回的评审对象', accepted_gap_notes: '已确认缺口',
  partial_error: '部分失败原因', review_end: '评审截止', cap_adjust: '组容量抬升', group_ids: '评审组',
  withdrawn: '已撤回', blocked: '未撤回', total_items: '包内条目数', unmatched: '未匹配文件夹',
  batch_status: '届次状态', finished: '是否收尾', requirement_code: '材料要求', account: '操作账号',
  from_ver: '起始版本', members_synced: '完成人明细同步', files_removed: '已删文件数', files_total: '文件总数',
  config_hash: '配置指纹', kept: '保留', type_code: '类型编码', version_no: '版本号', validation: '校验结果',
  to_stage: '目标阶段', day_key: '备份日期', issues: '待处理问题', attempt: '第几次尝试', error: '错误信息',
  extra_slot: '按额外材料登记', requirement_name: '材料要求名称',
  projects: '评审对象数', tasks: '任务数', submissions: '评分提交数', submission_id: '提交号',
  recommendation: '推荐档位', experts: '评委数', dropped_extremes: '去掉的极值', missing: '缺少数',
  expected_experts: '应评人数', short_panel: '评委不足', panel_empty: '未配评委', generic: '通用类型导出',
};
/** 状态/性质这类枚举值也翻成人话，否则日志里全是 reviewing、resubmitted 这种代码词 */
const VALUE_LABELS = {
  initial: '首次提交', revise: '撤回后修改重提', recheck: '材料更新后重评提交',
  manual: '手工新建', import: '汇总表导入', admin_assigned: '管理员指定', system_generated: '系统生成',
  application: '主材料', annex: '附件材料', substantive: '实质修改', minor: '细微修改',
  all: '全部覆盖', none: '不覆盖', ids: '逐条勾选', site: '站内提醒', sms: '短信',
  default: '内置（截止前一次）', custom: '自定义时间点',
};

const n = v => (Array.isArray(v) ? v.length : v);

/** 整句模板：只覆盖"每天都在发生"的那几个动作，其余走通用句式 */
const AUDIT_SENTENCES = {
  'project.import': d => `导入评审对象汇总表${d.filename ? `「${d.filename}」` : ''}：新增 ${d.imported ?? 0} 项、跳过 ${d.skipped ?? 0} 项、失败 ${d.failed ?? 0} 项（表内共 ${d.total_rows ?? 0} 行）`,
  'project.import_materials': d => `只导入材料包：挂接 ${d.attached ?? 0} 份、内容未变 ${d.unchanged ?? 0} 份、同名覆盖 ${d.replaced ?? 0} 份、失败 ${d.failed ?? 0} 份${d.file ? `（${d.file}）` : ''}`,
  'project.import_package': d => `导入评审材料包：新增 ${d.created ?? 0} 项、覆盖 ${d.overwritten ?? 0} 项、跳过 ${d.skipped ?? 0} 项${d.file ? `（${d.file}）` : ''}`,
  'assign.by_group': d => `一键按组派发：派出 ${d.assigned ?? 0} 条任务，回避等原因跳过 ${d.skipped ?? 0} 条`,
  'assign.group_sync': d => `派发本组任务：派出 ${n(d.assigned) ?? 0} 条、跳过 ${n(d.skipped) ?? 0} 条、收回 ${n(d.recalled) ?? 0} 条`,
  'assign.panel_set': d => `设定本组固定评委名单：新增 ${n(d.added) ?? 0} 人、移出 ${n(d.removed) ?? 0} 人${n(d.rejected) ? `、${d.rejected.length} 人不符合条件未加入` : ''}`,
  'assign.gap_accept': d => `确认这条回避缺口不补派：${d.reason || '（未填写原因）'}`,
  'review.submit': d => `提交评分：总分 ${d.total ?? '—'} 分、第 v${d.ver_no ?? '—'} 版（${VALUE_LABELS[d.origin] || d.origin || '首次提交'}）${n(d.warnings) ? `，带 ${d.warnings.length} 条提示` : ''}`,
  'review.withdraw': d => `撤回已提交评分（第 v${d.ver_no ?? '—'} 版）：${d.reason || '未填写原因'}`,
  'dashboard.remind': d => `向 ${d.count ?? 0} 位未提交专家发送催办`,
  /* 被拦下的写操作要说清"拦在哪道闸"：同样是 403，权限不足、账号停用、改密闸、截止闸的处置完全不同。 */
  'access.denied': d => `拦下一次写操作：${GATE_LABELS[d.code] || d.code || '未通过权限判定'}${d.reason ? `（${clip(String(d.reason))}）` : ''}`,
  'reminder.auto_send': d => `定时提醒自动发送：发给 ${d.sent_to ?? 0} 位还没评完的专家（${d.note || '—'}）`,
  'backup.create': d => `生成系统备份：${d.scope === 'full' ? '库 + 全部评审材料' : '仅数据库'}${d.bytes ? `，约 ${(d.bytes / 1048576).toFixed(1)} MB` : ''}`,
  /* 失败的回退必须一眼看出来：同一条 backup.restore 动作既写成功也写失败，
     句式不判 failed 的话，事后翻日志看到的是"按备份回退系统数据"，出事的正是这一条。 */
  'backup.restore': d => (d.failed ? `按备份回退系统数据失败：${d.message || d.code || '未记录原因'}`
    : `按备份回退系统数据${d.materials_restored ? `（含 ${d.materials_restored} 份材料）` : ''}`),
  'expert.batch_create': d => `批量建专家账号：成功 ${d.created ?? 0} 个${d.failed ? `、失败 ${d.failed} 个` : ''}`,
  'expert.reset_password': d => `重置专家口令${d.source ? `（${VALUE_LABELS[d.source] || d.source}）` : ''}`,
  'expert.view_credential': d => (d.revealed ? '查看了该专家的初始口令' : '尝试查看初始口令（未取到）'),
  'batch.status': d => `届次状态由「${STATUS_LABEL[d.from] || d.from || '—'}」推进为「${STATUS_LABEL[d.to] || d.to || '—'}」${d.force ? '（管理员强制）' : ''}`,
  'project.status': d => `评审对象状态由「${STATUS_LABEL[d.from] || d.from || '—'}」改为「${STATUS_LABEL[d.to] || d.to || '—'}」${d.reason ? `：${d.reason}` : ''}`,
};

const STATUS_LABEL = {
  draft: '草稿', importing: '导入中', reviewing: '评审中', summarized: '已汇总', archived: '已归档',
  ungrouped: '未分组', grouped: '已归组', assigned: '已派发', ready: '就绪',
};

/** 32 位十六进制的主键串：放进一句话里只是噪音（要看原件有"详情JSON"和"查看"弹窗） */
const ID_LIKE = /^[0-9a-f]{28,40}$/;
/** 届次与对象 ID 已各自成列，摘要里不再重复一遍 */
const SKIP_KEYS = new Set(['batch_id', 'object_id', 'project_id', 'at', 'snapshot_id']);
/** 一句话里不放长文：详情页与"详情JSON"才是看全文的地方 */
const clip = s => (s.length > 42 ? `${s.slice(0, 42)}…` : s);

/** 一条留痕 → 一句中文。detail 允许是对象或 JSON 串（库里存的是文本，导出读的是 detail_json 列）。 */
export function auditSummary(row, { objectLabels = AUDIT_OBJECT_LABELS, actionLabels = AUDIT_ACTION_LABELS } = {}) {
  if (!row) return '';
  const raw = row.detail !== undefined && row.detail !== null ? row.detail : row.detail_json;
  const d = typeof raw === 'string' ? safeJson(raw) : (raw || {});
  const label = actionLabels[row.action] || row.action || '操作';
  const sentence = AUDIT_SENTENCES[row.action];
  if (sentence) { try { return sentence(d, row); } catch { /* 数据缺键就退回通用句式，绝不因为翻译失败而丢日志 */ } }
  const otype = row.object_type ? (objectLabels[row.object_type] || row.object_type) : '';
  const bits = [label];
  if (otype && row.object_label) bits.push(`${otype}「${clip(String(row.object_label))}」`);
  else if (otype) bits.push(otype);
  for (const k of Object.keys(d)) {
    if (SKIP_KEYS.has(k) || d[k] === null || d[k] === undefined || d[k] === '') continue;
    const name = AUDIT_DETAIL_LABELS[k] || k;
    /* 布尔值一律说人话：「启用 false」这种写法读起来像"启用了个 false"，
       而这条留痕真正要说的是"把这条计划停用了" */
    const v = Array.isArray(d[k]) ? `${d[k].length} 项` : typeof d[k] === 'object' ? null
      : typeof d[k] === 'boolean' ? (d[k] ? '是' : '否') : String(d[k]);
    if (v === null || ID_LIKE.test(v)) continue;
    bits.push(`${name} ${clip(VALUE_LABELS[v] || v)}`);
  }
  return bits.join(' · ');
}
function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }

/**
 * 403 的几种来路要分开说：同样是"被拦下"，权限不足、口令没换、账号被停用，
 * 管理员处置的动作完全不同。日志里只写"403"等于没写。
 */
const GATE_LABELS = {
  FORBIDDEN: '权限判定未通过',
  PASSWORD_CHANGE_REQUIRED: '强制改密闸（ENFORCE_PWD_CHANGE 开着）',
};

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/**
 * 记下"谁试过改而没改成"。判据两条都必要，且必须只有这一处出口（两条 403 的来路都调它）：
 *   · **只记已登录身份**：401/无身份的拒绝不需要任何凭据就能刷，写日志等于帮人灌库，
 *     与"登录验证码被拒不写审计"是同一条纪律；
 *   · **只记写方法**：读接口越界一律 403/404 是常态（材料越权是刻意设计），
 *     全记下来只会把真正的越权尝试淹掉。
 * 留痕失败绝不能改变这次拒绝本身的答复，所以整段吞掉异常。
 */
export function noteWriteDenied(req, code, message, account = null) {
  try {
    const acc = account || req?.account || null;
    if (!acc || !WRITE_METHODS.has(String(req?.method || '').toUpperCase())) return null;
    const p = String(req?.originalUrl || req?.path || '');
    /* requireRole 那一路是在 `req.account` 赋值**之前**就拒绝的，所以账号要从调用方接进来，
       否则最该留痕的"角色不对被挡下"反而一条都记不上。
       这里用 `Object.create(req, …)` 而不是展开对象：Express 的 req 上 method/path/originalUrl/ip
       都是原型上的 getter，浅拷贝会把它们全丢成 undefined（而 audit() 落库要取来源地址）。 */
    const reqForAudit = (acc && !req.account) ? Object.create(req, { account: { value: acc, enumerable: true } }) : req;
    return audit(reqForAudit, {
      action: 'access.denied', objectType: 'api', objectId: p.slice(0, 120),
      objectLabel: `${req?.method} ${p}`.slice(0, 160),
      detail: { code: code || 'FORBIDDEN', reason: String(message || '').slice(0, 120) },
    });
  } catch { return null; }
}

/** 由对象反查届次，避免各调用点漏传 batch_id 导致日志无法按届次归集 */const BATCH_LOOKUP = {
  assign_task: 'SELECT batch_id FROM assign_task WHERE id = ?',
  project: 'SELECT batch_id FROM project WHERE id = ?',
  material: 'SELECT p.batch_id FROM material m JOIN project p ON p.id = m.project_id WHERE m.id = ?',
  material_version: 'SELECT p.batch_id FROM material_version v JOIN project p ON p.id = v.project_id WHERE v.id = ?',
  summary_snapshot: 'SELECT batch_id FROM summary_snapshot WHERE id = ?',
  review_group: 'SELECT batch_id FROM review_group WHERE id = ?',
  score_template: 'SELECT batch_id FROM score_template WHERE id = ?',
  batch: 'SELECT id AS batch_id FROM batch WHERE id = ?',
};

async function resolveBatch(objectType, objectId) {
  const sql = BATCH_LOOKUP[objectType];
  if (!sql || !objectId) return null;
  try { return (await db.get(sql, [objectId]))?.batch_id || null; } catch { return null; }
}

/**
 * 兜底落盘：库写不进时把这条审计以 JSONL 追加到本地文件，**由开机时的 replayAuditFallback() 回灌**。
 * 目录可能不存在（首次运行、克隆后的空仓库），appendFileSync 会直接 ENOENT，
 * 那样"兜底"就成了摆设——所以写之前先保证目录存在（只做一次，别每条审计都 mkdirSync）。
 */
let dirReady = false;
/**
 * 兜底文件攒够了就在**运行期**回灌一次。
 * 原先只有开机才回灌，于是有这么一段静默期：进程一直好好活着、库抖过那一下之后再没失败过，
 * 而失败期间落进文件的那批留痕就一直躺在文件里——日志页查不到、导出也导不出，
 * 只有 `/api/health` 的 `audit.fallback` 计数在悄悄涨。等重启才收，等于把取证能力押在"下次重启"上。
 * 三条护栏：阈值可为 0（关掉，回到只开机回灌）、体积检查每分钟最多一次（不每条审计都 stat）、
 * 同一时刻最多一个回灌在跑（`replayAuditFallback` 自己会先改名占位，重跑会空转）。
 */
let replayInFlight = false;
let lastReplayCheckAt = 0;
function maybeReplayFallback(file) {
  const threshold = Number(config.audit.fallbackReplayBytes) || 0;
  if (threshold <= 0 || replayInFlight) return;
  const now = Date.now();
  if (now - lastReplayCheckAt < 60000) return;
  lastReplayCheckAt = now;
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  if (size < threshold) return;
  replayInFlight = true;
  Promise.resolve(replayAuditFallback())
    .then(r => { if (r.replayed) console.log(`[audit] 兜底文件已达 ${(size / 1024).toFixed(0)}KB，运行期回灌 ${r.replayed} 条进库${r.left ? `，仍有 ${r.left} 条认不出/写不进` : ''}`); })
    .catch(e => console.warn('[audit] 运行期回灌失败（下次再试）:', e?.message || e))
    .finally(() => { replayInFlight = false; });
}

export function writeAuditFallback(record) {
  const file = config.audit.fallbackFile;
  if (!dirReady) { fs.mkdirSync(path.dirname(file), { recursive: true }); dirReady = true; }
  try {
    fs.appendFileSync(file, js({ ...record, at: record.at || nowStr() }) + '\n');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    fs.mkdirSync(path.dirname(file), { recursive: true });      // 目录被外部清掉时重建一次
    fs.appendFileSync(file, js({ ...record, at: record.at || nowStr() }) + '\n');
  }
  maybeReplayFallback(file);
  return file;
}

/**
 * 把兜底文件里的审计回灌进 `audit_log`。
 *
 * 需求 §十一 写的是"落到本地兜底文件**供回灌**"，而回灌这一步此前并不存在——
 * 于是"留痕不允许影响业务"的另一半落空了：库抖一下（备份换库、锁等待、队列超限）
 * 那几条关键操作就永远只躺在一个没人读的文件里，日志页查不到、导出也导不出，
 * 而 `/api/health` 的 `audit.fallback` 计数只是悄悄涨。
 *
 * 顺序是刻意的：**先把文件整体挪走再逐条插**，
 * ① 回灌期间新失败的行会写进一个新建的原路径文件，不会被我们截掉；
 * ② 中途崩溃时上一轮的 `.replaying` 残件下次开机先并回来，不会凭空消失；
 * ③ 插不进去的原样写回，宁可留着重试，绝不"读过就算数"。
 */
export async function replayAuditFallback() {
  const file = config.audit.fallbackFile;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  /* 上一次回灌中途挂掉留下的残件先并回主文件（按名字排序，保证时间顺序不乱） */
  const orphans = fs.readdirSync(dir).filter(x => x.startsWith(path.basename(file) + '.') && x.endsWith('.replaying')).sort();
  let merged = 0;
  for (const o of orphans) {
    const p = path.join(dir, o);
    try {
      const body = fs.readFileSync(p, 'utf8').trim();
      if (body) fs.appendFileSync(file, body + '\n');
      fs.rmSync(p, { force: true });
      merged += 1;
    } catch (e) { console.error(`[audit] 回灌残件 ${o} 合并失败，原样留着：`, e.message); }
  }
  if (!fs.existsSync(file)) return { replayed: 0, left: 0, merged };

  const inflight = `${file}.${Date.now()}.replaying`;
  fs.renameSync(file, inflight);                                 // 同目录改名，必然同盘
  const lines = fs.readFileSync(inflight, 'utf8').split('\n').map(x => x.trim()).filter(Boolean);
  const rest = [];
  let done = 0;
  for (const line of lines) {
    let r = null;
    try { r = JSON.parse(line); } catch { rest.push(line); continue; }   // 认不出的行留着给人看，不静默丢
    if (!r || !r.action) { rest.push(line); continue; }
    try {
      await db.run(`INSERT INTO audit_log (${COLS}) VALUES ${ONE}`, [
        newId(), r.batchId ?? null, r.actor ?? null, r.role || 'system', r.action, r.objectType || null,
        r.objectId ?? null, r.objectLabel ?? null, js(r.detail ?? {}), r.ip || '', r.at || nowStr(),
      ]);
      done += 1;
    } catch (e) {
      rest.push(line);
      console.error('[audit] 回灌一条失败（留在文件里下次再试）:', e.message);
    }
  }
  let replayPreserved = false;
  if (rest.length) {
    try { fs.appendFileSync(file, rest.join('\n') + '\n'); }
    catch (e) {
      replayPreserved = true;
      console.error('[audit] 回灌后写回剩余行失败，保留回灌原件:', e.message);
      try { fs.renameSync(inflight, `${file}.${Date.now()}.replay-failed`); }
      catch (re) { console.error('[audit] 保留回灌原件也失败，需人工处理:', re.message); }
    }
  }
  /**
   * 剩余行太多就把这一坨**改名留档**，而不是继续堆在主文件上。
   * 改名而不是删除：认不出的行必须留着给人看，这条纪律不因体积而破；
   * 但一个坏环境（库一直写不进、或灌了读不懂的行）也不该把日志目录写爆。
   * 归档后缀 `.oversize` 不会被上面的残件合并逻辑扫到（那条只认 `.replaying`）。
   */
  if (rest.length) {
    try {
      const size = fs.statSync(file).size;
      if (size > Number(config.audit.fallbackMaxBytes || 8388608)) {
        const archive = `${file}.${Date.now()}.oversize`;
        fs.renameSync(file, archive);
        console.warn(`[audit] 兜底文件剩余 ${(size / 1024).toFixed(0)}KB 超过上限，已整份留档到 ${archive}（一行未删，需人工看过后再清理）`);
      }
    } catch { /* 归档失败就继续堆着，宁可占空间也不丢行 */ }
  }
  if (!replayPreserved) { try { fs.rmSync(inflight, { force: true }); } catch { /* 删不掉也只是占一行目录 */ } }
  if (done) counters.replayed += done;
  return { replayed: done, left: rest.length, merged };
}

const COLS = 'id, batch_id, actor_id, actor_role, action, object_type, object_id, object_label, detail_json, ip, created_at';
const ONE = '(?,?,?,?,?,?,?,?,?,?,?)';

/**
 * 审计写入队列。
 *
 * 为什么要合批：专家长驻翻阅时预览、提交、撤回都会留痕，原本每条审计一次 INSERT，
 * SQLite 同步写会阻塞事件循环。高峰期这些写和业务查询抢同一份资源，是最容易放大延迟的地方。
 *
 * 语义保持：调用方 await 仍然表示"这条留痕已经落库或已落兜底文件"（不是丢进后台就返回），
 * 只是同一时间片内的多条合并成一次多值 INSERT。空闲时几乎零额外延迟（setImmediate 一帧），
 * 繁忙时自动合批。任何失败都不向上抛——留痕不允许影响业务，但要落兜底文件并打日志。
 */
let queue = [];
let scheduled = null;
/* 单消费者：scheduled 只保证"合并批次被调度一次"，flushAudit 与定时排空仍可能同时进来。
   没有这个闸时两个 drain 会各自 splice 队列，虽不丢行，但会多打一轮空批与重复计数。 */
let draining = null;
let flushing = false;
const counters = { enqueued: 0, written: 0, batches: 0, fallback: 0, dropped: 0, replayed: 0 };

function writeBatch(rows) {
  counters.batches += 1;
  return db.run(
    `INSERT INTO audit_log (${COLS}) VALUES ${rows.map(() => ONE).join(',')}`,
    rows.flatMap(r => r.fields),
  ).then(() => { counters.written += rows.length; })
    .catch(e => {
      console.error('[audit] 写入失败:', e.message);
      for (const r of rows) {
        try {
          writeAuditFallback({ error: e.message, ...r.record });
          counters.fallback += 1;
        } catch (e2) {
          counters.dropped += 1;
          console.error('[audit] 兜底文件写入失败:', e2.message);   // 磁盘故障级别，只留控制台痕迹
        }
      }
    });
}

function drain() {
  if (draining) return draining;
  scheduled = null;
  const run = (async () => {
    while (queue.length) {
      const batch = queue.splice(0, config.audit.batchSize);
      await writeBatch(batch);
      /* 队列过长说明数据库已经不行了：优先保住进程，超出上限的按兜底文件落，不再无限堆积内存 */
      if (queue.length > config.audit.queueMax) {
        const overflow = queue.splice(0, queue.length - config.audit.queueMax);
        for (const r of overflow) {
          try { writeAuditFallback({ error: `队列超限 ${config.audit.queueMax}`, ...r.record }); counters.fallback += 1; }
          catch { counters.dropped += 1; }
        }
      }
    }
  })();
  draining = run;
  run.then(() => { if (draining === run) draining = null; },
    () => { if (draining === run) draining = null; });
  return run;
}

/** 立即把在途审计写完（优雅退出、测试断言前调用） */
export async function flushAudit() {
  flushing = true;
  try {
    if (scheduled) await scheduled;
    else if (queue.length) await drain();
    while (queue.length || scheduled) {
      if (scheduled) await scheduled;
      else if (queue.length) await drain();
    }
  } finally { flushing = false; }
}

/** 关键操作全程留痕；写入失败不阻断业务，但会打日志 */
export async function audit(req, { action, objectType, objectId = null, objectLabel = null, batchId = null, detail = {}, actorOverride = null }) {
  const acc = req?.account || null;
  /* actorOverride 供无会话、但能从票据里认出票面账号的路径使用（如 bearer 预览取流）。
     未传时完全沿用 req.account，现有调用方行为不变。 */
  const actorId = actorOverride ? (actorOverride.actorId ?? null) : (acc?.id ?? null);
  const actorRole = actorOverride ? (actorOverride.actorRole ?? 'system') : (acc?.role ?? 'system');
  let bid = batchId || null;
  let error = null;
  if (!bid) { try { bid = await resolveBatch(objectType, objectId); } catch (e) { error = e.message; } }
  const at = nowStr();
  const record = {
    action, objectType, objectId, objectLabel, batchId: bid,
    actor: actorId, role: actorRole, detail,
    /* ip 也要进兜底记录：少了它，回灌出来的那条留痕就没有来源地址，
       而"谁在什么地址上做了这件事"正是事后追查最常用的一列。 */
    ip: req?.clientIp || req?.ip || '',
  };
  const fields = [newId(), bid, actorId, actorRole, action, objectType, objectId,
    objectLabel, js(detail), req?.clientIp || req?.ip || '', at];
  counters.enqueued += 1;

  if (error) {                                    // 连届次反查都失败：直接走兜底，不进队列
    try { writeAuditFallback({ error, ...record }); counters.fallback += 1; }
    catch (e2) { counters.dropped += 1; console.error('[audit] 兜底文件写入失败:', e2.message); }
    return;
  }

  /* 硬上限必须在入队前判：原来的上限只在每批写完后检查队列长度，数据库持续失败时
     新审计仍能不断 push，峰值会越过配置值。到这里已经无法保证"写库"，
     就按既定语义落兜底文件，绝不因为留痕把业务拖住。 */
  if (queue.length >= config.audit.queueMax) {
    try { writeAuditFallback({ error: `队列已满 ${config.audit.queueMax}`, ...record }); counters.fallback += 1; }
    catch (e2) { counters.dropped += 1; console.error('[audit] 兜底文件写入失败:', e2.message); }
    return;
  }
  queue.push({ fields, record });
  if (flushing) await drain();
  else {
    if (!scheduled) scheduled = new Promise(res => setImmediate(() => { drain().then(res, res); }));
    await scheduled;
  }
}

export async function auditSystem(fields) {
  return audit(null, fields);
}

/** 供 /api/health 观测：留痕是否在被合批消化、有没有走兜底 */
export function auditStats() {
  return { ...counters, pending: queue.length, batch_size: config.audit.batchSize, queue_max: config.audit.queueMax };
}
