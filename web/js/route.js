/**
 * hash 路由里与"账号"有关的两段纯逻辑。
 *
 * 单独成一个模块只为一件事：这两段可以在 Node 里直接断言（见 `scripts/check-robustness.mjs` 的
 * H 段），不必起浏览器、不必登录，"换号该落到哪儿"这条口径就有人守着。
 *
 * 为什么需要它：评审工作台挂在 `#/console?task=<任务号>` 上，而这个号是**当前登录账号的**任务 id。
 * 服务端按评审隔离写死 `WHERE id = ? AND expert_id = ?`，别人的号打不通，只会回一句 404
 * 「评审任务不存在或不属于你」——规则本身没错（跨对象访问一律 404 而不是 403，需求 §八）。
 * 错在界面会把上一个账号的深链原样留给下一个账号：同一个浏览器里退出再登录，地址栏一个字没变，
 * 新账号一进工作台就撞在这条死胡同报错上，非要他自己点别的栏目再回来才恢复。
 * 所以"换了号"这个动作必须把**跟着账号走的界面状态**清掉，这一段就是那条判定。
 */

/** 各路由上"跟着账号走"的对象参数：换号之后一律不许留；普通筛选参数不在此列 */
const ACCOUNT_SCOPED = {
  console: ['task', 'task_id'],
  batches: ['id'],
  panel: ['group_id'],
  groups: ['group_id'],
  assign: ['group_id'],
  summary: ['snapshot'],
  dashboard: ['batch_id'],
};

/**
 * `#/console?task=x&pane=mat` → `{ key:'console', params:{ task:'x', pane:'mat' } }`。
 * 解析只这一份，app.js 与这里的自检共用（两处各切一遍迟早分叉）。
 */
export function splitHash(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const [key, qs] = raw.split('?');
  return { key: key || '', params: Object.fromEntries(new URLSearchParams(qs || '')) };
}

/** 角色首页：两种管理角色都看板、专家待评列表（工作台不算首页，它要靠任务号定位） */
export const homeHash = role => `#/${['admin', 'department_admin'].includes(role) ? 'dashboard' : 'mytasks'}`;

/**
 * 换号时该把地址栏改写成什么。
 * @param {string} hash 当前 hash
 * @param {string} role 新账号的角色
 * @returns {string} `''`＝不用动；否则是要 replace 过去的新 hash
 */
export function dropAccountScopedHash(hash, role = 'expert') {
  const { key, params } = splitHash(hash);
  const names = ACCOUNT_SCOPED[key];
  if (!names || !names.some(n => params[n] !== undefined)) return '';
  /* 工作台没有"不带任务号也能看"的形态，深链一摘就失去意义，直接回本角色首页：
     专家落回待评列表、管理员落回看板，那一步走的永远是他自己的数据 */
  return homeHash(role);
}

/**
 * 离开当前页前的守卫（2026-11-07 五视角审阅·交互）：汇总表打分的分数只存在内存，
 * 切路由/回退会整页重渲染而丢分。视图在有未保存输入时注册一个守卫，路由切换前先问一句。
 * 守卫返回 true=放行、false=留在原页；视图卸载后守卫自检 isConnected 自动失效，不会拦别的页。
 * 只留一个槽位：同一时刻只有一个视图在屏上。
 */
let leaveGuard = null;
export const setLeaveGuard = fn => { leaveGuard = fn; };
export const clearLeaveGuard = fn => { if (leaveGuard === fn) leaveGuard = null; };
export async function allowLeave() { return leaveGuard ? !!(await leaveGuard()) : true; }
