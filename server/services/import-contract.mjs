/**
 * 导入通道的共享契约。
 *
 * 三个导入服务（汇总表 / 材料包 / 建组评委派发表）过去各写一套字面量与名称归一化：
 * 同一个 `same_project` 标记散在两处，标题比对一处用精确 SQL、一处用 normText、一处只去空格，
 * 结果"同一项成果"在三条通道里可能得到不同判定。这里收成唯一出处：
 *   · ISSUE_CODE / DECISION：跨服务与下游消费方共用的稳定标记，不再各自写字符串；
 *   · titleKey()：成果名称的归一化键（全半角、破折号、大小写、空白、标点；不剥离任何词）。
 *
 * 改这里等于同时改三条通道，任何一条的判重口径都不许再私写一份。
 */

export const ISSUE_CODE = Object.freeze({
  SAME_PROJECT: 'same_project',
});

export const DECISION = Object.freeze({
  CREATE: 'create',
  OVERWRITE_PENDING: 'overwrite_pending',
  BLOCKED: 'blocked',
  ATTACH_ONLY: 'attach_only',
});

const DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

const toHalf = s => String(s ?? '').replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  .replace(/\u3000/g, ' ');

/** 成果名称的归一化键：与材料包匹配使用的口径一致（去标点/空白/大小写/常见后缀） */
export function titleKey(s) {
  let t = toHalf(s).replace(DASHES, '-').toLowerCase();
  t = t.replace(/[\s\u00A0]+/g, '');
  t = t.replace(/[^0-9a-z\u4E00-\u9FFF-]/g, '');
  /* 只做"同一名称的不同写法"归一，**不剥离任何词**：
     "附件/材料/学院/大学" 都可能是有意义的名称组成部分（与材料文件夹名判定不是一回事）。 */
  return t.replace(/-/g, '');
}
