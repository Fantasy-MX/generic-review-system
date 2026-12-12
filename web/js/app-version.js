/**
 * 版本探针：发现服务端已经换了版本，就在页面下方挂一条提示，由用户自己选时机刷新。
 *
 * 为什么值得为这件事写一个模块：静态资源是 must-revalidate（改完刷新即生效），
 * 但"页面一直开着不刷新"才是评审现场最常见的状态。管理员修一个 bug 重新发版后，
 * 已经加载的模块是旧的、之后点开的视图是新的，两套混在一起会出些解释不通的错。
 * 自动刷新最省事，但会把专家正打到一半的分、管理员传到一半的包一起打断，
 * 所以这里只提示不动手——刷新由人决定，草稿本来也都在服务端。
 */
import { api } from './api.js';
import { h } from './ui.js';

const INTERVAL_MS = 10 * 60 * 1000;            // 10 分钟问一次，一次一个几百字节的请求
let known = '';
let shown = false;
let timer = null;

async function probe() {
  const d = await api.get('/api/meta/version');
  return String(d.build || '');
}

function showBar() {
  if (shown) return;
  shown = true;
  const bar = h('div', { class: 'update-bar', role: 'status' },
    h('span', {}, '系统已发布新版本，当前页面仍是旧版。为避免打断正在进行的评分与上传，不会自动刷新。'),
    h('button', { class: 'btn sm primary', onclick: () => location.reload() }, '立即刷新'),
    h('button', { class: 'btn sm ghost', onclick: () => bar.remove() }, '稍后'));
  document.body.append(bar);
}

/** @returns {Promise<boolean>} 是否成功取到基线版本（取不到就整个模块静默退出） */
export async function startVersionWatch() {
  try { known = await probe(); } catch { return false; }   // 离线/服务未起：不提示也不报错
  if (!known) return false;
  const check = async () => {
    if (shown || document.hidden) return;                  // 已经提示过 / 页面在后台，不打扰
    let now = '';
    try { now = await probe(); } catch { return; }         // 网络抖动一次不算换版
    if (now && now !== known) showBar();
  };
  timer = setInterval(check, INTERVAL_MS);
  window.addEventListener('focus', check);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  return true;
}

/** 单测与自检脚本用：停掉定时器 */
export function stopVersionWatch() {
  if (timer) clearInterval(timer);
  timer = null;
  shown = false;
  document.querySelectorAll('.update-bar').forEach(n => n.remove());
}

/** 自检脚本直接喂一个版本号进来，验证提示条确实挂得出来 */
export function noticeNewVersion() { showBar(); }
