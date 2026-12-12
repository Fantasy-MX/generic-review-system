/**
 * 「本组评审对象数上限」的唯一判据（需求方 2026-10-20 拍定）。
 *
 * 一句话规则：**上限只允许被抬，谁要把评审对象加到超过上限，谁就得先表态。**
 *
 * 两条路都走本文件，判定与 SQL 各只有一份，不存在"页面上拦得住、导入能绕过去"的第二套口径：
 *
 *   ① 成果信息汇总表 / 材料包导入（`xlsx-import.mjs` 的 `raiseGroupCaps`）
 *      表里写了几项就是几项，导入时当场没有人可问——落库后按实际条数直接抬上限，不需要表态。
 *   ② 页面上手工「分入本组」与「跨组调剂」（`group.routes.mjs` / `grouping.mjs`）
 *      第一次不带表态照旧拒绝，但把"该抬到几"算清楚随 409 下发（`cap_adjust`）；
 *      管理员在界面勾选「同时把本组上限调到 N」后带 `group_cap_ack=1` 重发，才真的写库。
 *      这与导入那套「预告 + 表态」是同一个形状：服务端先给数、界面只负责问一次、勾选才改。
 *
 * 三条边界与导入完全一致：
 *   **只抬不降**（降到实际数会把管理员设过的更宽口径改窄）、
 *   **绝不动下限**（下限表达"这组至少评几项"的意图，由管理员在「编辑评审组」里定）、
 *   **改的是组自己的 `max_projects`，不动届次参数**（届次参数只是新建组时的默认值）。
 *
 * 默认值 1 / 50 来自届次参数（`PARAM_PRESETS.校级`），本文件不另存一份数字。
 */
import { db } from '../db/index.mjs';
import { conflict } from '../lib/errors.mjs';

/**
 * 导入自动建组的评审对象数下限固定值。
 * 不取届次参数：届次下限是"人工建组时希望这组至少评几项"的意图，导入不该替管理员决定这件事，
 * 否则表里一个只写了 1 项的小组会在派发前被"低于下限"拦住（需求方 2026-10-20 定的第 3 条）。
 */
export const IMPORT_GROUP_MIN_PROJECTS = 1;

/**
 * 只抬不降的判定：`want`（加完该有的条数）超过现上限时给出调整计划，否则 null。
 * 计划对象就是界面与接口共用的那个形状——`cap_adjust`（表态用）与 `groups_adjusted`（回报用）都出自这里。
 * @param {{id?:string,name?:string,min_projects?:number,max_projects?:number}} group
 * @param {number} want 调整之后本组应有的评审对象条数
 */
export function groupCapPlan(group, want) {
  const from = Number(group?.max_projects ?? 0);
  const next = Number(want ?? 0);
  if (!Number.isFinite(next) || !(next > from)) return null;
  return {
    group_id: group.id, name: group.name, from, to: next, projects: next,
    group: {
      id: group.id, name: group.name,
      min_projects: Number(group.min_projects ?? 0), max_projects: from,
    },
  };
}

/**
 * 手工归组/跨组调剂超过本组上限时的 409：一个字节都不写，只把"抬到几"交给界面去问。
 * @param {object} group 目标组（含 min_projects / max_projects）
 * @param {number} want 加完该有的条数
 * @param {string} label 报错里怎么称呼这个组（本组 / 目标组）
 */
export function capAckConflict(group, want, label = '本组') {
  const plan = groupCapPlan(group, want);
  const from = plan ? plan.from : Number(group?.max_projects ?? 0);
  const to = plan ? plan.to : Number(want ?? 0);
  const min = Number(group?.min_projects ?? 0);
  return conflict(
    `加入后「${group?.name ?? ''}」的评审对象数将达 ${to} 项，超过${label}上限 ${from} 项，本次没有写入。`
    + `确认要加入的话，请勾选「同时把${label}上限调到 ${to}」后重新提交（上限只抬不降，下限 ${min} 不动，届次参数不受影响）。`
    + `由汇总表 / 材料包导入建组归组时不受本条限制：表里写了几项就是几项，上限会按实际条数自动抬。`,
    { code: 'GROUP_CAP_ACK', cap_adjust: plan });
}

/**
 * 事务内把本组上限抬到 `want`（只抬不降、不动 `min_projects`）；没抬返回 null。
 * 条件 UPDATE（`AND max_projects < ?`）：两个管理员同时表态也不会后一个把前一个抬高的值压回去。
 * @param {object} dbo 事务句柄（必须在调用方的事务里，与归组写入一起提交）
 */
export async function raiseCapToIn(dbo, groupId, want) {
  const g = await dbo.get('SELECT id, name, min_projects, max_projects FROM review_group WHERE id = ?', [groupId]);
  if (!g) return null;
  const plan = groupCapPlan(g, want);
  if (!plan) return null;
  await dbo.run('UPDATE review_group SET max_projects = ? WHERE id = ? AND max_projects < ?', [plan.to, groupId, plan.to]);
  return plan;
}

/** 事务外版本：页面手工归组/调剂的表态落地（调用方没有开事务时用这一句） */
export const raiseCapTo = (groupId, want) => db.tx(t => raiseCapToIn(t, groupId, want));

/**
 * 导入收尾：把「本次动过的评审组」的评审对象数上限抬到库里的实际条数。
 * 条数必须在同一个事务里重算 `COUNT(*)`——链接刚写完，读排在事务外会拿到旧值。
 * 判定与 UPDATE 都复用 `raiseCapToIn`，与页面手工那条路同一份 SQL。
 * @param {Iterable<string>} groupIds 组 id（可以是 Set，导入是逐行攒出来的）
 */
export async function raiseGroupCaps(groupIds) {
  const ids = [...new Set([...(groupIds || [])].filter(Boolean))];
  if (!ids.length) return [];
  const raised = [];
  await db.tx(async t => {
    for (const id of ids) {
      const c = await t.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [id]);
      const plan = await raiseCapToIn(t, id, Number(c?.c || 0));
      if (plan) raised.push(plan);
    }
  });
  return raised;
}
