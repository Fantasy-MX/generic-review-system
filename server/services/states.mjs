import { conflict } from '../lib/errors.mjs';
import { MATERIAL_KIND, STAGE_KIND, RESPONSE_MODE } from '../lib/value-sets.mjs';
import { nowStr } from '../lib/util.mjs';

/**
 * 状态机集中定义。需求要求"单向推进，不允许跳状态"，
 * 所有状态变更必须走 assertProjectMove / moveProject / assertTaskMove，避免各模块各写一套。
 * 真实存在的合法回退必须写进表里（而不是在调用点偷偷 UPDATE），否则状态定义与真实状态脱节，
 * 看板与导出就会出现"已完成却仍有未评任务"这类无法解释的组合。
 */

export const PROJECT_STATUS = {
  imported: '已导入',
  grouped: '已分组',
  reviewing: '评审中',
  done: '已完成',
  summarized: '已汇总',
  /**
   * locked 在库的 CHECK 约束里就是合法值，且分组/分配/导入/改基本信息六处都按"已锁定"挡住了操作，
   * 但当前代码路径还没有写它的地方（锁定动作现在只落在汇总快照上）。
   * 它必须留在这份字典里：只要库里存在一行 locked，界面就要能读出中文而不是显示英文原值。
   */
  locked: '已锁定',
};
const PROJECT_NEXT = {
  imported: ['grouped'],
  grouped: ['reviewing', 'imported'],        // 撤回分组回到未分组
  /* reviewing → grouped：本组任务被全部收回之后，这条评审对象实际上已经没人评了，
     继续停在「评审中」会让看板出现"评审中却零任务"的死局（应派/已派与进度都对不上）。
     这是「下发后纠错调整」的必经一步：先收回任务 → 退回已分组 → 才能换组或撤回未分组。 */
  reviewing: ['done', 'grouped'],
  /* done → reviewing：向组内追加评委、或专家在截止前撤回评分后，该评审对象重新回到"评审中"；
     summarized → done：管理员解锁快照重算。两条都是系统真实会发生的路径，写进表里统一受控。 */
  done: ['summarized', 'reviewing'],
  summarized: ['done'],                      // 仅由 unlockSummary 触发，调用方须留痕
  locked: [],                                // 终态：任何调整都要先由锁定方撤销，不能在这里放行
};

/**
 * 合法回退：走这些边的变更除断言外还要求调用方给出 reason，一并写进留痕。
 * 这里列出的每一条都必须同时存在于 PROJECT_NEXT（否则就是一条"声明了却走不通"的边，
 * 只会让状态定义和真实状态机分叉）。
 */
const PROJECT_ROLLBACK = new Set(['done→reviewing', 'summarized→done', 'grouped→imported', 'reviewing→grouped']);
export const isProjectRollback = (from, to) => PROJECT_ROLLBACK.has(`${from}→${to}`);

export function assertProjectMove(from, to, label = '') {
  if (from === to) return true;
  if (!(PROJECT_NEXT[from] || []).includes(to)) {
    throw conflict(`${label}状态不能从「${PROJECT_STATUS[from] || from}」变更为「${PROJECT_STATUS[to] || to}」，允许的下一步：${(PROJECT_NEXT[from] || []).map(s => PROJECT_STATUS[s]).join('、') || '无（已锁定）'}`);
  }
  return true;
}
export const projectNext = from => PROJECT_NEXT[from] || [];

/**
 * 统一的项目状态写入：断言合法边 → UPDATE → 返回是否真的变了。
 * 目的：把散落在 assign / review / summary / group 里的裸 UPDATE 收拢回来，
 * 让"不允许跳状态"这条需求在任何一条路径上都成立。
 * @param {object} dbo 事务句柄或全局 db
 * @param {{id:string,status:string,title?:string}} project
 */
export async function moveProject(dbo, project, to, { label = '', reason = '' } = {}) {
  if (!project || !to || project.status === to) return false;
  assertProjectMove(project.status, to, label || `评审对象「${project.title || project.id}」`);
  if (isProjectRollback(project.status, to) && !reason) {
    throw conflict(`评审对象「${project.title || project.id}」属于状态回退，调用方必须说明原因后再变更`);
  }
  await dbo.run('UPDATE project SET status = ?, updated_at = ? WHERE id = ?', [to, nowStr(), project.id]);
  return true;
}

export const TASK_STATUS = {
  pending: '待评审',
  in_progress: '进行中',
  submitted: '已提交',
  needs_recheck: '需重评',
  resubmitted: '已重提',
  replaced: '已替换',
};
const TASK_NEXT = {
  pending: ['in_progress', 'submitted', 'replaced'],
  in_progress: ['submitted', 'replaced'],
  submitted: ['in_progress', 'needs_recheck', 'replaced'],   // in_progress = 截止前撤回修改
  needs_recheck: ['resubmitted', 'in_progress', 'replaced'], // in_progress = 重评中撤回
  resubmitted: ['in_progress', 'needs_recheck', 'replaced'],
  replaced: [],
};

export function assertTaskMove(from, to, who = '该任务') {
  if (from === to) return true;
  if (!(TASK_NEXT[from] || []).includes(to)) {
    throw conflict(`${who}当前为「${TASK_STATUS[from] || from}」，不能变更为「${TASK_STATUS[to] || to}」`);
  }
  return true;
}
export const taskNext = from => TASK_NEXT[from] || [];
export const SUBMITTED_STATES = new Set(['submitted', 'resubmitted']);
export const OPEN_STATES = new Set(['pending', 'in_progress', 'needs_recheck']);

export const BATCH_STATUS = { draft: '草稿', importing: '导入中', reviewing: '评审中', summarized: '已汇总', archived: '已归档' };

/**
 * "评审是否已开始"的统一判定，只此一处。批量导入的两条通道按这一刀切行为：
 *   未开始 —— 同名文件可以被批量覆盖，并且**不记录历史版本**（材料还没进过任何专家的手，
 *              留一串 v1/v2/v3 只是噪音；此时改错了直接再导一次即可）；
 *   已开始 —— 批量导入只新增此前不存在的评审对象、以及为"表已导入但文件没到"的评审对象补挂缺失材料；
 *              已存在评审对象的文件一律不动，要换必须由管理员单份上传新版本（走重评流程、留版本链）。
 * 届次状态之外还要看这一项评审对象是否已经派发过任务：只要有人被派到，他打开看到的就是当前这份文件，
 * 这时替换不记历史会让"专家究竟看的哪一版"无从追溯——所以按已开始处理。
 */
export const REVIEW_STARTED_STATUSES = ['reviewing', 'summarized', 'archived'];
export const reviewStartedByStatus = status => REVIEW_STARTED_STATUSES.includes(String(status || ''));

export const CHANGE_TYPE = { initial: '首次上传', supplement: '补充附件', substantive: '实质修改' };
/**
 * 材料的落库分类（`material.kind` 的 CHECK 值域）与阶段类型/评分方式：
 * 定义在 lib/value-sets.mjs（配置校验层也要用，而 lib 不许依赖 services），
 * 这里只是随域字典一起再导出，让界面与校验读同一份。
 * 通用评审类型的材料要求（可自定义名称、份数、扩展名）走 `requirement_code`，kind 只是
 * 存储侧的大类：不属于 application/annex 的要求一律落成 other；
 * 界面上看到的材料名来自该届次的材料要求配置，不是这份字典。
 */
export { MATERIAL_KIND, STAGE_KIND, RESPONSE_MODE };
export const MATERIAL_KINDS = Object.keys(MATERIAL_KIND);
export const CATEGORY_14 = [
  ['01', '构建“大思政”育人格局'], ['02', '基础学科人才培养'], ['03', '一体推进教育科技人才发展'],
  ['04', '实施高等教育综合改革'], ['05', '重塑课程体系和教学内容'], ['06', '“新工科”领域战略急需人才培养'],
  ['07', '“新医科”领域战略急需人才培养'], ['08', '“新农科”领域战略急需人才培养'], ['09', '“新文科”领域战略急需人才培养'],
  ['10', '深化创新创业与实践教育改革'], ['11', '构建面向未来的高等教育新形态'], ['12', '提高教师教学能力'],
  ['13', '深化教育教学评价改革'], ['14', '其他'],
];
/**
 * 类别名称一律按代码现算：库里不再存 category_name 列。
 * 存一份名称就要负责同步——字典改词时（历史上真发生过）旧行会一直显示旧名，
 * 而界面上"代码 + 名称"两半来自两个来源，看着像数据错了。
 */
const CAT_NAME_MAP = new Map(CATEGORY_14);
export const categoryName = code => CAT_NAME_MAP.get(String(code ?? '').trim()) || null;
/**
 * 主材料四章节（S1~S4）已从系统整体移除：正文、创新点、推广效果这些内容以主材料 PDF 为准，
 * 不再结构化入库、不再手工补录、也不进导出表列。因此配套的 project_section 表、
 * 届次参数 section1~4_max_chars、域字典的 sections 分组一并删除——
 * 留一份"有字段、有参数、没人读写"的定义，比删掉更容易误导后来的人。
 */
/**
 * 任务是怎么落到这位评委手上的。
 * auto 的实际含义是"按评审组的固定评委名单批量派发"（services/assign.mjs 的 assignByGroup），
 * 早期文案写作"按方向自动匹配"，方向（研究方向分组）这个概念早就从系统里删掉了，
 * 沿用旧说法会让管理员以为存在某种自动匹配算法。字典改到与代码一致，界面只读这一份。
 * replaced 不在 assign_task.assign_method 的 CHECK 里——替换动作会把新任务写成 manual、
 * 原任务转历史，任务本身不会带 replaced 这个方法值。它只活在派发放回结果与留痕文案里
 * （syncGroupTasks 的 recalled/held），界面与导出要读同一个词，所以一并下发。
 */
export const ASSIGN_METHOD = { auto: '按组自动派发', manual: '管理员指定', claim: '专家认领（已停用）', replaced: '收回/替换承接' };

/**
 * 备份与恢复的词表。界面上"这份是哪来的、成没成、校验过没有"都读这一份，
 * 与 backup_record 的 CHECK 约束同源——改状态名时两处一起改，漏一处建表就会拒绝写入。
 */
export const BACKUP_KIND = { manual: '手动备份', scheduled: '每日定时', pre_restore: '回退前快照' };
export const BACKUP_SCOPE = { data: '仅数据库', full: '数据库 + 材料' };
export const BACKUP_STATUS = { running: '进行中', success: '已完成', failed: '失败', deleted: '已清理' };
export const BACKUP_VERIFY = { unverified: '未校验', ok: '校验通过', bad: '校验不通过' };
export const RESTORE_STATUS = {
  pending: '准备中', applying_db: '正在还原数据库', applying_materials: '正在还原材料',
  verifying: '正在校验', rolled_back: '已自动退回', done: '回退完成', failed: '回退失败',
};

/**
 * 届次状态边：原先写在路由里，属于"状态机定义散落在调用点"——新增一条边就得改路由，
 * 而且界面拿不到合法边只能自己抄一份。收回来后，路由只做断言，界面通过 /api/meta/domain 读同一份。
 */
export const BATCH_NEXT = {
  draft: ['importing', 'reviewing'],
  importing: ['reviewing', 'draft'],
  reviewing: ['summarized'],
  summarized: ['reviewing', 'archived'],
  archived: [],
};
export const batchNext = from => BATCH_NEXT[from] || [];
export function assertBatchMove(from, to) {
  const label = BATCH_STATUS[to] || to;
  if (!(BATCH_NEXT[from] || []).includes(to)) {
    throw conflict(`届次状态不能从「${BATCH_STATUS[from] || from}」变更为「${label}」，允许的下一步：${batchNext(from).map(s => BATCH_STATUS[s]).join('、') || '无'}`);
  }
  return true;
}

/**
 * 「评审对象的基本信息」的唯一定义：七项，界面、导入、导出、校验都按这一份渲染。
 * 顺序就是表单与详情表的展示顺序；`from` 记它来自汇总表的哪一列，
 * 让"表头改了、字段没跟上"这类漂移一眼能查出来。
 * 关键词、曾获奖励、成果分类名称、起始/完成/申请时间与主材料四章节都已从此移除（类别名称按类别代码现算，不落库）。
 */
export const PROJECT_BASE_INFO = [
  { key: 'title', label: '评审对象名称', from: '推荐成果名称', type: 'text' },
  { key: 'recommend_seq', label: '原始序号', from: '单位推荐序号', type: 'int', hint: '管理员导入时的全部项目序号，允许重复、允许留空' },
  { key: 'first_member_name', label: '第一完成人姓名', from: '第一完成人姓名', type: 'text' },
  { key: 'members_text', label: '完成人', from: '成果完成人总人数 + 第一～第十完成人姓名', type: 'text', hint: '按「张三、李四、王五」拼接，人数以表内总人数为准' },
  { key: 'category_code', label: '类别代码', from: '类别代码', type: 'code' },
  { key: 'practice_years', label: '实践检验期（年）', from: '实践检验期（年）', type: 'num' },
  { key: 'is_reform_outcome', label: '是否为教改项目转化成果', from: '是否为教改项目转化成果', type: 'bool' },
];
export const BASE_INFO_KEYS = PROJECT_BASE_INFO.map(f => f.key);

/** 状态机与字典的整体导出：界面按这一份渲染标签与可推进项，服务端不再各处硬编码中文 */
export const DOMAIN_STATE = {
  project_status: { values: PROJECT_STATUS, next: PROJECT_NEXT, rollback: [...PROJECT_ROLLBACK] },
  task_status: { values: TASK_STATUS, next: TASK_NEXT, submitted: [...SUBMITTED_STATES], open: [...OPEN_STATES] },
  batch_status: { values: BATCH_STATUS, next: BATCH_NEXT, chain: Object.keys(BATCH_STATUS) },
  change_type: { values: CHANGE_TYPE },
  material_kind: { values: MATERIAL_KIND, order: MATERIAL_KINDS },
  stage_kind: { values: STAGE_KIND, keys: Object.keys(STAGE_KIND) },
  response_mode: { values: RESPONSE_MODE, keys: Object.keys(RESPONSE_MODE) },
  assign_method: { values: ASSIGN_METHOD },
  /* 基本信息七项的标签与"来自表内哪一列"随域字典下发：界面不再自己抄一份字段清单 */
  project_base_info: { values: Object.fromEntries(PROJECT_BASE_INFO.map(f => [f.key, f.label])), fields: PROJECT_BASE_INFO },
  category_14: { values: Object.fromEntries(CATEGORY_14) },
  /* 备份与恢复的状态词表（含回退作业，界面与日志都只读这一份） */
  backup_kind: { values: BACKUP_KIND },
  backup_scope: { values: BACKUP_SCOPE },
  backup_status: { values: BACKUP_STATUS },
  backup_verify: { values: BACKUP_VERIFY },
  restore_status: { values: RESTORE_STATUS },
};
