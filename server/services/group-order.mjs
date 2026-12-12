/**
 * 序号的唯一维护处，两件事在这一份文件里：
 *
 * ① 组内序号 `project_group_link.ordinal`：每个评审组内从 1 开始连续编号，
 *    表示"这项评审对象在本组里的排序位置"；与「原始序号」（`project.recommend_seq`，
 *    导入表里的全部项目序号）是两件事。只在归组、跨组调剂、撤回未分组、管理员手工排序时改动；
 *    未分组时没有这一行，也就不存在组内序号。
 * ② 组顺序 `review_group.ordinal`：一个届次内从 1 开始连续编号，表示"这个组排在第几位"。
 *    建组顺序建错了不用改库，管理员在「建组并归组」里拖一下就能调（需求 §9.4）。
 *
 * 排序判据也只写在这里：读侧一律拼 `groupOrderSql('g')`，不许各条 SQL 自己排 created_at，
 * 否则"界面顺序 / 下拉顺序 / 导出分段顺序"迟早分叉。
 * 所有函数第一个参数都是事务对象 `t`（`db.tx` 的回调参数），保证与调用方的写入在同一事务里。
 */

/** 追加到组末：取当前最大值 + 1 */
export async function nextOrdinal(t, groupId) {
  const r = await t.get('SELECT COALESCE(MAX(ordinal), 0) AS m FROM project_group_link WHERE group_id = ?', [groupId]);
  return Number(r?.m || 0) + 1;
}

/** 按现有 ordinal 重排为 1..N；ordinal 为空的历史行排在同序号之后，再按原始序号与入库先后收口 */
export async function renumberGroup(t, groupId) {
  const rows = await t.all(
    `SELECT l.id FROM project_group_link l JOIN project p ON p.id = l.project_id
      WHERE l.group_id = ?
      ORDER BY CASE WHEN l.ordinal IS NULL THEN 1 ELSE 0 END, l.ordinal, p.recommend_seq, p.id`, [groupId]);
  for (let i = 0; i < rows.length; i += 1) {
    await t.run('UPDATE project_group_link SET ordinal = ? WHERE id = ?', [i + 1, rows[i].id]);
  }
  return rows.length;
}

/** 管理员手工排序：按给定 project_ids 的顺序写成 1..N；调用方负责校验这些 id 都属于该组 */
export async function setGroupOrder(t, groupId, projectIds) {
  const rows = await t.all('SELECT id, project_id FROM project_group_link WHERE group_id = ?', [groupId]);
  const byProject = new Map(rows.map(r => [String(r.project_id), r.id]));
  for (let i = 0; i < projectIds.length; i += 1) {
    const linkId = byProject.get(String(projectIds[i]));
    if (linkId) await t.run('UPDATE project_group_link SET ordinal = ? WHERE id = ?', [i + 1, linkId]);
  }
  return renumberGroup(t, groupId);
}

/* ===================== ② 组顺序（review_group.ordinal） ===================== */

/**
 * 组列表的统一排序串。
 *
 * 为什么不是直接 `ORDER BY ordinal`：老库补列后、或某条路漏写序号时，NULL 在 SQLite 的
 * ASC 里排最前，那会让"没编号的组"插到最上面，看起来像随机顺序。这里把空值垫到最后，
 * 再按建组先后收口——同一批组任何两次查询拿到的次序都一致（翻页、下拉、导出分段才不会跳）。
 * @param {string} alias review_group 的表别名（如 'g'；无别名传 ''）
 */
export const groupOrderSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `CASE WHEN ${p}ordinal IS NULL THEN 1 ELSE 0 END, ${p}ordinal, ${p}created_at`;
};

/** 追加到本届次组末：取当前最大值 + 1（与组内序号同一套取号方式，调用方须在事务里） */
export async function nextGroupOrdinal(t, batchId) {
  const r = await t.get('SELECT COALESCE(MAX(ordinal), 0) AS m FROM review_group WHERE batch_id = ?', [batchId]);
  return Number(r?.m || 0) + 1;
}

/** 把本届次的组按现有 ordinal 重排成 1..N（删组后收口，不留空洞） */
export async function renumberBatchGroups(t, batchId) {
  const rows = await t.all(
    `SELECT id FROM review_group WHERE batch_id = ? ORDER BY ${groupOrderSql()}, id`, [batchId]);
  for (let i = 0; i < rows.length; i += 1) {
    await t.run('UPDATE review_group SET ordinal = ? WHERE id = ?', [i + 1, rows[i].id]);
  }
  return rows.length;
}

/**
 * 管理员手工调整组顺序：按给定 group_ids 的顺序写成本届次的 1..N。
 * 调用方（路由）负责先校验这些 id 恰好覆盖本届次全部组，这里只管写号与收口。
 */
export async function setBatchGroupOrder(t, batchId, groupIds) {
  const rows = await t.all('SELECT id FROM review_group WHERE batch_id = ?', [batchId]);
  const byId = new Map(rows.map(r => [String(r.id), r.id]));
  for (let i = 0; i < groupIds.length; i += 1) {
    const id = byId.get(String(groupIds[i]));
    if (id) await t.run('UPDATE review_group SET ordinal = ? WHERE id = ?', [i + 1, id]);
  }
  return renumberBatchGroups(t, batchId);
}
