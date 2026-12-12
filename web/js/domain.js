/**
 * 界面词表与状态边的唯一来源。
 *
 * 这些中文标签以前在 6 个视图里各抄一份（TASK_LABEL 出现在 console/dashboard/grid/mytasks/panel/projects），
 * 服务端新增一个状态，界面就露出英文 key；改一处忘五处是这类系统最容易复发的缺陷。
 * 现在本地只留一份兜底默认（取不到服务端字典时界面照常可用），
 * 登录后由 loadDomain() 用 /api/meta/domain 的返回覆盖：服务端加一行字典，全站标签与"可推进状态"同步生效。
 */
import { api } from './api.js';

/* 角色与页面权限口径：导航、路由守卫、顶栏身份与各受限视图共用，避免同一角色在不同页面说法不一。 */
export const ROLE_LABEL = Object.freeze({ admin: '超级管理员', department_admin: '部门管理员', expert: '评审专家', system: '系统' });
export const roleLabel = role => ROLE_LABEL[role] || role || '未知角色';
export const isSuperAdmin = user => user?.role === 'admin';
export const isDepartmentAdmin = user => user?.role === 'department_admin';
export const isManagement = user => isSuperAdmin(user) || isDepartmentAdmin(user);

const ADMIN_ONLY_VIEWS = Object.freeze({
  admins: '管理员与权限', experts: '专家管理', 'review-types': '评审类型', backup: '备份与恢复',
});
/** 返回空串表示可访问；受限深链由视图调用本函数就地提示，不依赖导航是否隐藏。 */
export const adminOnlyDenial = (user, key) => {
  if (isSuperAdmin(user) || !ADMIN_ONLY_VIEWS[key]) return '';
  return `无权限：${ADMIN_ONLY_VIEWS[key]}仅超级管理员可访问。当前账号为${roleLabel(user?.role)}。`;
};

const DEFAULTS = () => ({
  project_status: {
    values: { imported: '已导入', grouped: '已分组', reviewing: '评审中', done: '已完成', summarized: '已汇总', locked: '已锁定' },
    next: { imported: ['grouped'], grouped: ['reviewing', 'imported'], reviewing: ['done', 'grouped'], done: ['summarized', 'reviewing'], summarized: ['done'], locked: [] },
    rollback: ['done→reviewing', 'summarized→done', 'grouped→imported', 'reviewing→grouped'],
  },
  task_status: {
    values: { pending: '待评审', in_progress: '进行中', submitted: '已提交', needs_recheck: '需重评', resubmitted: '已重提', replaced: '已替换' },
    next: { pending: ['in_progress', 'submitted', 'replaced'], in_progress: ['submitted', 'replaced'], submitted: ['in_progress', 'needs_recheck', 'replaced'], needs_recheck: ['resubmitted', 'in_progress', 'replaced'], resubmitted: ['in_progress', 'needs_recheck', 'replaced'], replaced: [] },
    submitted: ['submitted', 'resubmitted'],
    open: ['pending', 'in_progress', 'needs_recheck'],
  },
  batch_status: {
    values: { draft: '草稿', importing: '导入中', reviewing: '评审中', summarized: '已汇总', archived: '已归档' },
    next: { draft: ['importing', 'reviewing'], importing: ['reviewing', 'draft'], reviewing: ['summarized'], summarized: ['reviewing', 'archived'], archived: [] },
    chain: ['draft', 'importing', 'reviewing', 'summarized', 'archived'],
  },

  change_type: { values: { initial: '首次上传', supplement: '补充附件', substantive: '实质修改' } },
  material_kind: { values: { application: '主材料', annex: '附件材料', other: '其他材料' }, order: ['application', 'annex', 'other'] },
  /* 阶段类型与评分方式的中文文案同样由服务端 states.mjs 一处定义，界面不另抄一份 */
  stage_kind: { values: { qualification: '资格审核', review: '专家评审', vote: '委员会投票', confirmation: '结果确认', other: '其他阶段' }, keys: ['qualification', 'review', 'vote', 'confirmation', 'other'] },
  response_mode: { values: { total_only: '整体打分', indicator: '分指标打分', qualitative: '定性评价' }, keys: ['total_only', 'indicator', 'qualitative'] },
  materials: [{ kind: 'application', name: '教学成果奖申报书', sort: 1 }, { kind: 'annex', name: '教学成果奖申报书附件', sort: 2 }],
  /* 与库的 CHECK 约束一致：任务只会是按组派发 / 管理员指定 / 已停用的专家认领，替换后的新任务记 manual。
     replaced 不入库，只出现在派发放回（收回名单外任务）与留痕文案里，服务端一并下发，界面不另写一份。 */
  assign_method: { values: { auto: '按组自动派发', manual: '管理员指定', claim: '专家认领（已停用）', replaced: '收回/替换承接' } },
  /* 改分组的闸门分类：哪些任务还能收回、哪些已经带了分数。由服务端 grouping.mjs 从状态机推出来，
     界面自己数 pending/in_progress 的话，加一个任务状态就会和真实闸门对不上。 */
  task_recall: { recallable: ['pending', 'in_progress'], scored: ['submitted', 'resubmitted', 'needs_recheck'] },
  retired_param_keys: [],
  import_item_status: {
    values: {
      pending: '待处理', doing: '进行中', done: '已入库', replaced: '已覆盖（不记历史版本）',
      unchanged: '内容一致', kept: '未改动（评审已开始）', declined: '未确认覆盖，保持当前版',
      skipped: '本包无该材料', failed: '失败', cancelled: '已取消',
    },
  },
  import_action: {
    values: { initial: '首次挂接', replace: '同名覆盖（不记历史版本）', unchanged: '内容一致，不处理',
      kept: '评审已开始，不改动', skip: '本包未含该材料', new_version: '新增版本（实质修改）' },
  },
  /* 批量导入的阶段口径由服务端判定（哪些届次状态算评审已开始、同名文件有几种处理方式），
     界面只照抄：自己数 reviewing/summarized/archived 的那份早晚会和后端判定的不一致。 */
  overwrite_mode: { values: { all: '全部覆盖（不记录历史版本）', none: '保留库中当前版，只挂缺失的', ids: '逐条指定覆盖' } },
  review_started_statuses: ['reviewing', 'summarized', 'archived'],
  // 汇总口径三张表：键与服务端 lib/params.mjs 一致，缺失分与逾期分的可选值并不相同（zero / include），分开两份
  summary_strategy: { values: { plain_avg: '全部取平均', drop_high_low: '去掉最高最低后平均', weighted: '指标加权平均（已停用策略）', vote: '票数汇总', recommendation: '推荐意见汇总', consensus: '共识汇总' }, keys: ['plain_avg', 'drop_high_low', 'vote', 'recommendation', 'consensus'] },
  summary_missing_policy: { values: { exclude: '不计入', zero: '按 0 分计入', abort: '中止并报错' }, keys: ['exclude', 'zero', 'abort'] },
  summary_overdue_policy: { values: { exclude: '不计入', include: '计入', abort: '中止并报错' }, keys: ['exclude', 'include', 'abort'] },
  /* 「评审对象的基本信息」七项与 14 个类别代码：服务端 states.mjs 是唯一出处，这里是断网兜底副本，
     test:contract 逐字比对两者，改一处不改另一处当场红。 */
  project_base_info: {
    values: {
      title: '评审对象名称', recommend_seq: '原始序号', first_member_name: '第一完成人姓名',
      members_text: '完成人', category_code: '类别代码', practice_years: '实践检验期（年）',
      is_reform_outcome: '是否为教改项目转化成果',
    },
    fields: [
      { key: 'title', label: '评审对象名称', from: '推荐成果名称', type: 'text' },
      { key: 'recommend_seq', label: '原始序号', from: '单位推荐序号', type: 'int', hint: '管理员导入时的全部项目序号，允许重复、允许留空' },
      { key: 'first_member_name', label: '第一完成人姓名', from: '第一完成人姓名', type: 'text' },
      { key: 'members_text', label: '完成人', from: '成果完成人总人数 + 第一～第十完成人姓名', type: 'text', hint: '按「张三、李四、王五」拼接，人数以表内总人数为准' },
      { key: 'category_code', label: '类别代码', from: '类别代码', type: 'code' },
      { key: 'practice_years', label: '实践检验期（年）', from: '实践检验期（年）', type: 'num' },
      { key: 'is_reform_outcome', label: '是否为教改项目转化成果', from: '是否为教改项目转化成果', type: 'bool' },
    ],
  },
  category_14: {
    values: {
      '01': '构建“大思政”育人格局', '02': '基础学科人才培养', '03': '一体推进教育科技人才发展', '04': '实施高等教育综合改革',
      '05': '重塑课程体系和教学内容', '06': '“新工科”领域战略急需人才培养', '07': '“新医科”领域战略急需人才培养',
      '08': '“新农科”领域战略急需人才培养', '09': '“新文科”领域战略急需人才培养', '10': '深化创新创业与实践教育改革',
      '11': '构建面向未来的高等教育新形态', '12': '提高教师教学能力', '13': '深化教育教学评价改革', '14': '其他',
    },
  },
  /* 备份与恢复的词表：与 server/services/states.mjs 逐字一致（test:contract C 段比对），
     界面显示"这份是哪来的、成没成、校验过没有"只读这一份。 */
  backup_kind: { values: { manual: '手动备份', scheduled: '每日定时', pre_restore: '回退前快照' } },
  backup_scope: { values: { data: '仅数据库', full: '数据库 + 材料' } },
  backup_status: { values: { running: '进行中', success: '已完成', failed: '失败', deleted: '已清理' } },
  backup_verify: { values: { unverified: '未校验', ok: '校验通过', bad: '校验不通过' } },
  restore_status: {
    values: {
      pending: '准备中', applying_db: '正在还原数据库', applying_materials: '正在还原材料',
      verifying: '正在校验', rolled_back: '已自动退回', done: '回退完成', failed: '回退失败',
    },
  },
  // 兜底文案与 server/lib/audit.mjs 的 AUDIT_ACTION_LABELS 逐字一致
  audit_action: {
    values: {
      'auth.login': '登录成功', 'auth.login_fail': '登录失败', 'auth.logout': '退出登录', 'auth.change_password': '修改密码',
      'auth.password_expired': '口令到期需更换',
      'access.denied': '被拦下的写操作',
      'batch.create': '新建届次', 'batch.auto_status': '阶段自动推进', 'batch.update': '修改届次信息', 'batch.status': '推进届次状态', 'batch.params_update': '调整届次参数', 'batch.delete': '删除届次',
      'review_type.create': '新建评审类型', 'review_type.version_create': '新建评审类型版本', 'review_type.version_update': '修改评审类型版本', 'review_type.publish': '发布评审类型版本',
      'workflow.transition': '推进或回退评审阶段', 'workflow.decision': '记录阶段业务决策',
      'template.create': '新建评分表', 'template.update': '修改评分表', 'template.activate': '启用评分表',
      'project.create': '手工新建评审对象', 'project.update': '修改基本信息',
      'project.status': '变更评审对象状态', 'project.delete': '删除评审对象',
      'project.import': '导入评审对象汇总表', 'project.import_configured': '按评审类型配置导入', 'project.import_materials': '导入材料包（只挂材料）', 'project.import_package': '导入评审材料包（表+材料）',
      'group.create': '新建评审组', 'group.update': '修改评审组', 'group.delete': '删除评审组',
      'group.assign_projects': '评审对象归组', 'group.move_project': '跨组调剂', 'group.reorder': '调整组内序号', 'group.reorder_groups': '调整组顺序', 'group.import_panel': '导入建组·评委·派发',
      'group.withdraw': '撤回未分组', 'assign.recall': '收回未评分任务',
      'expert.create': '新建专家账号', 'expert.batch_create': '批量建专家账号', 'expert.update': '修改专家资料',
      'expert.delete': '删除专家账号',
      'expert.status': '变更专家账号状态', 'expert.reset_password': '重置专家口令', 'expert.view_credential': '查看专家初始口令',
      'admin.create': '新建部门管理员', 'admin.update': '修改部门管理员', 'admin.reset_password': '重置部门管理员口令',
      'admin.credential_view': '查看部门管理员初始口令', 'batch.managers_update': '设置届次管辖管理员',
      'assign.panel_set': '设置本组固定评委名单', 'assign.group_sync': '派发本组任务', 'assign.by_group': '一键按组派发全部',
      'assign.gap_accept': '接受回避缺口（确认不补派）',
      'assign.manual': '管理员指定分配', 'assign.one': '个别补派评委', 'assign.replace': '中途替换评委',
      'material.create': '新增材料条目', 'material.attach_preview': '挂载 PDF 预览文件', 'material.upload_version': '上传材料新版本',
      'material.revert': '恢复历史版本', 'material.remove': '移除材料',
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
      'reminder.plan_add': '新增定时提醒', 'reminder.plan_remove': '删除定时提醒',
      'reminder.plan_toggle': '启停定时提醒', 'reminder.auto_send': '定时提醒自动发送',
      'export.projects': '导出评审对象清单', 'export.my_projects': '导出本人待评清单', 'export.score_matrix': '导出评审对象×专家得分表',
      'export.live_scores': '导出实时评分过程稿', 'export.final': '一键导出评审结果', 'export.ranking': '导出排名表',
      'export.detail': '导出评分明细（每位专家总分与总体意见）', 'export.progress': '导出评审进度', 'export.audit': '导出操作日志',
      'export.material_pack': '导出评审材料包', 'export.project_pack': '导出单个评审对象材料包',
      'assign.auto': '按组自动派发（已并入一键派发）', 'assign.fill': '补齐分配（已停用）', 'assign.claim': '专家认领任务（已停用）',
      'review.draft': '暂存总分与总体意见草稿（已并入草稿保存）',
      'summary.precheck': '汇总前校验（已并入试算）', 'summary.dry_run': '试算汇总（已并入生成快照）',
      'project.sections_update': '保存主材料正文（四章节已不再入库，正文只在主材料 PDF 里读）',
      'seed.bootstrap': '初始化演示数据', 'system.bootstrap': '首次运行初始化系统',
    },
  },
  audit_object: {
    values: {
      account: '账号', batch: '届次', score_template: '评分表', score_indicator: '评分参考维度',
      review_type: '评审类型', review_type_version: '评审类型版本', batch_stage: '评审阶段', stage_decision: '阶段决策',
      project: '评审对象', review_group: '评审组', assign_task: '评审任务', review_sheet: '评分单',
      material: '评审材料', material_version: '材料版本', summary_snapshot: '汇总快照', reminder: '催办提醒',
      upload_session: '上传会话', import_job: '导入作业', import_job_item: '导入条目',
      backup: '备份', backup_plan: '备份计划', restore_job: '回退作业',
      assign_gap: '回避缺口', reminder_plan: '提醒计划',
      export: '导出', system: '系统', api: '接口',
    },
  },
});

let dict = DEFAULTS();
let limits = {};
let loaded = false;

/** 服务端字典覆盖本地兜底：只覆盖返回里有的部分，缺什么留什么 */
export function applyDomain(payload) {
  const d = payload?.domain;
  if (!d) return false;
  const merged = DEFAULTS();
  for (const key of Object.keys(merged)) {
    const inc = d[key];
    if (inc === undefined || inc === null) continue;           // 服务端没给这一项：保留兜底，界面不塌
    const base = merged[key];
    if (Array.isArray(inc)) merged[key] = [...inc];            // 数组就是全集（材料清单、可回退边），整体替换不做拼装
    else if (typeof inc !== 'object') merged[key] = inc;
    else {
      const next = { ...base, ...inc };
      if (inc.values && typeof inc.values === 'object' && !Array.isArray(inc.values)) {
        next.values = { ...(base && base.values && !Array.isArray(base.values) ? base.values : {}), ...inc.values };
      }
      merged[key] = next;                                     // 字典：服务端为准，本地只补服务端没有的键
    }
  }
  dict = merged;
  limits = payload.limits || limits;
  loaded = true;
  return true;
}

export const domainLoaded = () => loaded;
export async function loadDomain() {
  try {
    const r = await api.get('/api/meta/domain');
    return applyDomain(r);
  } catch { return false; }                 // 拿不到就用本地兜底：界面不能因为一个字典接口而白屏
}

/** 通用取值：labelOf('task_status', 'needs_recheck') → '需重评'；未知 key 原样显示，绝不显示空白 */
export const labelOf = (group, key) => {
  const v = dict[group]?.values?.[key];
  return v === undefined ? (key ?? '—') : v;
};
export const labelsOf = group => ({ ...(dict[group]?.values || {}) });
export const nextOf = (group, from) => [...(dict[group]?.next?.[from] || [])];
export const isRollback = (group, from, to) => (dict[group]?.rollback || []).includes(`${from}→${to}`);
export const listsOf = group => dict[group] || {};
export const importLimits = () => ({ ...limits });

/** 材料两份的固定顺序与全名（导入向导、材料页共用） */
export const materialOrder = () => [...(dict.material_kind.order || ['application', 'annex'])];
export const materialItems = () => [...(dict.materials || [])].sort((a, b) => (a.sort || 0) - (b.sort || 0));
export const kindShort = kind => labelOf('material_kind', kind);
export const kindFull = kind => materialItems().find(m => m.kind === kind)?.name || kindShort(kind);

/* 常见组合的便捷导出：视图里直接写 PROJ_LABEL[...] 的旧代码可以原样改用这些函数 */
export const projLabel = s => labelOf('project_status', s);
export const taskLabel = s => labelOf('task_status', s);
export const batchLabel = s => labelOf('batch_status', s);
export const changeLabel = t => labelOf('change_type', t);
export const assignLabel = m => labelOf('assign_method', m);
export const itemStatusLabel = s => labelOf('import_item_status', s);
export const importActionLabel = a => labelOf('import_action', a);
export const overwriteModeLabel = m => labelOf('overwrite_mode', m);
/** 哪些届次状态代表"评审已经开始"（服务端判定，界面不再自己列） */
export const reviewStartedStatuses = () => [...(dict.review_started_statuses || ['reviewing', 'summarized', 'archived'])];
export const isReviewStartedBatch = status => reviewStartedStatuses().includes(String(status || ''));
export const projNext = s => nextOf('project_status', s);
/**
 * 界面上的"推进"下拉只给向前走的边。
 * 回退边（撤回未分组、退回评审中、解锁重算）各有自己的前置条件与影响面，
 * 由「分组与评委」「评分汇总」按各自规则触发，不能混在评审对象页的下拉里。
 */
export const projForwardNext = s => projNext(s).filter(to => !isRollback('project_status', s, to));
export const batchNext = s => nextOf('batch_status', s);
/** 届次状态的正序链条（草稿→导入中→评审中→已汇总→已归档）：界面上的时间轴与"已完成几步"都读它 */
export const batchChain = () => [...(listsOf('batch_status').chain || Object.keys(dict.batch_status?.values || {}))];
export const taskIsSubmitted = s => (listsOf('task_status').submitted || []).includes(s);
export const taskIsOpen = s => (listsOf('task_status').open || []).includes(s);
/**
 * 改分组闸门的两种"挡住"：已提交评分（含需重评）＝硬挡，只能替换评委；
 * 未评分＝软挡，勾选收回任务后可以继续。分类由服务端下发，界面不自己列状态名。
 */
export const recallableStates = () => [...(listsOf('task_recall').recallable || ['pending', 'in_progress'])];
export const scoredStates = () => [...(listsOf('task_recall').scored || ['submitted', 'resubmitted', 'needs_recheck'])];
export const taskIsRecallable = s => recallableStates().includes(s);
export const taskHasScore = s => scoredStates().includes(s);

/**
 * 枚举参数的可选项与中文说明。
 * 分组名直接用届次参数的键名（summary_strategy / summary_missing_policy / …），
 * 服务端加一个枚举参数只需要在 PARAM_DEFS 加一行、在标签表加一行，界面下拉自动就有中文。
 * entriesOf 给 <select> 用：顺序取服务端 keys（可选值全集），文案取 values。
 */
export const entriesOf = group => {
  const d = dict[group] || {};
  const keys = d.keys || Object.keys(d.values || {});
  return keys.map(k => [k, labelOf(group, k)]);
};
export const strategyLabel = s => labelOf('summary_strategy', s);
/**
 * 「评审对象的基本信息」有哪几项、叫什么名，由服务端 PROJECT_BASE_INFO 一处定义并下发；
 * 界面按这一份渲染详情与表单，加一个字段只改服务端。
 */
export const baseInfoFields = () => (listsOf('project_base_info').fields || []).map(f => ({ ...f }));
/** 类别代码 → 名称（库里不存名称，一律现算） */
export const categoryLabel = code => labelOf('category_14', code);
export const categoryList = () => Object.entries(dict.category_14?.values || {});
export const missingPolicyLabel = s => labelOf('summary_missing_policy', s);
export const overduePolicyLabel = s => labelOf('summary_overdue_policy', s);
/** 备份与恢复的词表出口：界面只显示这几个函数，不在视图里另写一份状态名 */
export const backupKindLabel = k => labelOf('backup_kind', k);
export const backupScopeLabel = s => labelOf('backup_scope', s);
export const backupStatusLabel = s => labelOf('backup_status', s);
export const backupVerifyLabel = v => labelOf('backup_verify', v);
export const restoreStatusLabel = s => labelOf('restore_status', s);
/** 参数键 → 该键的取值文案（届次参数页与快照详情共用一份说法） */
export const paramValueLabel = (key, v) => (v === undefined || v === null || v === '' ? '—' : labelOf(key, v));

/**
 * 活字典视图：与上面同名常量写法一致（PROJ_LABEL[s] 或 {...PROJ_LABEL}），
 * 但读到的一定是 loadDomain() 覆盖之后的值——字典是异步到达的，
 * 若导出普通对象，视图模块加载时就固化成兜底值，服务端改标签前端永远看不见。
 */
const valuesView = group => new Proxy(Object.create(null), {
  get: (_, k) => (typeof k === 'string' ? dict[group]?.values?.[k] : undefined),
  has: (_, k) => Boolean(dict[group]?.values?.[k]),
  ownKeys: () => Object.keys(dict[group]?.values || {}),
  getOwnPropertyDescriptor: (_, k) => (k in (dict[group]?.values || {})
    ? { enumerable: true, configurable: true, value: dict[group].values[k] } : undefined),
});
const nextView = group => new Proxy(Object.create(null), {
  get: (_, k) => [...(dict[group]?.next?.[k] || [])],
  ownKeys: () => Object.keys(dict[group]?.next || {}),
  getOwnPropertyDescriptor: (_, k) => ({ enumerable: true, configurable: true, value: [...(dict[group]?.next?.[k] || [])] }),
});

export const PROJ_LABEL = valuesView('project_status');
export const PROJ_NEXT = nextView('project_status');
export const TASK_LABEL = valuesView('task_status');
export const TASK_NEXT = nextView('task_status');
export const BATCH_LABEL = valuesView('batch_status');
export const BATCH_NEXT = nextView('batch_status');
export const CHANGE_LABEL = valuesView('change_type');
export const ASSIGN_LABEL = valuesView('assign_method');
export const KIND_LABEL = valuesView('material_kind');                  // 短标签（主材料 / 附件）
export const KIND_FULL = new Proxy(Object.create(null), {               // 全名（材料页与导入向导用的正式名称）
  get: (_, k) => (typeof k === 'string' ? kindFull(k) : undefined),
  has: (_, k) => materialOrder().includes(k),
  ownKeys: () => materialOrder(),
  getOwnPropertyDescriptor: (_, k) => (materialOrder().includes(k)
    ? { enumerable: true, configurable: true, value: kindFull(k) } : undefined),
});
export const IMPORT_ITEM_LABEL = valuesView('import_item_status');
export const IMPORT_ACTION_LABEL = valuesView('import_action');
/**
 * 材料导入计划里每份材料"将执行什么"：文案取服务端的 import_action 字典，颜色留在界面层。
 * 用 getter 而不是写死字符串，否则服务端改了措辞，导入预览与结果表还是旧叫法。
 * pending 是界面自己的状态（材料还没传），服务端不会下发这个 key，所以单独给。
 */
const MAT_CLS = { initial: 'ok', new_version: 'warn', replace: 'danger', kept: 'grey', unchanged: 'grey', pending: 'danger' };
export const MAT_ACTION = {
  get initial() { return [importActionLabel('initial'), MAT_CLS.initial]; },
  get new_version() { return [importActionLabel('new_version'), MAT_CLS.new_version]; },
  /* 同名覆盖不记录历史版本：这一档必须用醒目色，管理员点确认前就该看出它和"追加版本"不是一回事 */
  get replace() { return [importActionLabel('replace'), MAT_CLS.replace]; },
  get kept() { return [importActionLabel('kept'), MAT_CLS.kept]; },
  get unchanged() { return [importActionLabel('unchanged'), MAT_CLS.unchanged]; },
  get pending() { return ['未找到，待补传', MAT_CLS.pending]; },
};

/**
 * 留痕动作/对象的中文说明。
 * 原先 audit.js、dashboard.js、projects.js 各抄一份，措辞已经分叉（同一 action 在日志页叫"提交评分"、
 * 在评审对象页叫"专家提交整体总分"），服务端新增动作时三个页面里总有一个露出英文 key。
 * 现在字典定义在动作产生的一侧（server/lib/audit.mjs），随 /api/meta/domain 下发，本地这份只是兜底。
 */
export const AUDIT_ACTION = valuesView('audit_action');
export const AUDIT_OBJECT = valuesView('audit_object');
export const auditActionLabel = a => labelOf('audit_action', a);
export const auditObjectLabel = t => labelOf('audit_object', t);

/** 状态色仍归界面层（ui.js 的 PROJECT_CLS/TASK_CLS/CHANGE_CLS）：颜色不是数据，不下发 */
