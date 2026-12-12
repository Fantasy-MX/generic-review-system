/**
 * 汇总的纯计算判据（无副作用、无 DB 访问）。
 * 从 summary.mjs 拆出：这两条判据被统计、导出、快照清理共用，单独成文件后可以独立阅读与测试；
 * summary.mjs 继续 re-export，调用方无需改路径。
 * （preloadSummaryBundle 是 IO 函数，仍留在 summary.mjs，其注释已归位。）
 */

/**
 * 专家提交时绑定的材料版本集（`review_submission.ver_set_json`）与项目当前版本集的关系——
 * **"这份旧分还算不算"的唯一判据**（2026-10-22 深审收敛：先前四处各自写一遍版本集比较，
 * 其中两处是在调用点就地重算，判据一变就漏改一处）。
 *
 * 返回 `null` = 仍然计入；返回一句中文 = 这项分数不再代表专家对"现在这份材料"的意见，按缺失处理。
 *
 * 为什么不是"版本集一模一样才算"：那是把"号变没变"当成了"专家看的东西变没变"。
 * 实测反例——管理员在专家提交之后**补一份附件**（`change_type=supplement`，界面与需求都写着
 * "补充附件，不触发重评"）：那条材料的版本号 +1，版本集不等，于是专家已经交上来的 88 分
 * 从汇总里消失（`used_count` 1→0），而任务状态仍是「已提交」、催办名单不点他、
 * 专家端也不显示需重评——没有任何一处说得清"这个分不算了"。
 * 现在判据看的是**变更性质**：
 *   · 提交之后出现过实质修改（substantive）→ 不计入（与 `needs_recheck` 是同一事实的两种表述）；
 *   · 只是补挂或补充（initial / supplement）→ 继续计入，专家评的那几份材料一个字节都没变；
 *   · 专家评过的那份材料被**移出清单** → 评审依据消失，仍按不计入；
 *   · 版本行对不上号（历史数据不完整、说不清是哪一版变的）→ 保守按不计入，宁缺不错。
 * `versions` 传这一版评审对象的**全部**版本行（含历史）：判断"提交之后有没有实质修改"必须看得见中间那几版。
 */
export function versionSetDrift(subSet, curSet, versions = []) {
  const s = subSet || {}, c = curSet || {};
  for (const m of new Set([...Object.keys(s), ...Object.keys(c)])) {
    const had = Object.prototype.hasOwnProperty.call(s, m);
    const now = Object.prototype.hasOwnProperty.call(c, m);
    if (had && now && Number(s[m]) === Number(c[m])) continue;          // 这一份没动
    if (had && !now) return '专家评过的材料已被移出本评审对象的材料清单，该分数仅作追溯';
    const from = had ? Number(s[m]) : 0;
    const later = versions.filter(v => v.material_id === m && Number(v.ver_no) > from);
    if (!later.length) return '评分绑定的材料版本与当前版本不一致（历史分数仅用于追溯）';
    if (later.some(v => v.change_type === 'substantive')) return '专家评分对应的材料已实质更新，尚未重评（历史分数仅用于追溯）';
  }
  return null;
}


export function planSnapshotPrune(list, keep) {
  const n = Math.max(0, Number(keep) || 0);
  if (!n) return [];
  const fresh = (list || []).filter(x => !Number(x.locked))
    .sort((a, b) => String(b.calc_at || '').localeCompare(String(a.calc_at || ''))
      || Number(b.seq_no || 0) - Number(a.seq_no || 0));
  return fresh.slice(n).map(x => x.id);
}
