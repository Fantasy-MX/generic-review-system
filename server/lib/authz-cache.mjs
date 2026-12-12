import config from '../config.mjs';

/**
 * 极短 TTL 的授权/身份结果缓存。
 *
 * 为什么要它：专家长时间驻留翻阅材料时，浏览器 PDF 查看器会持续发区间请求；
 * 而每个请求都固定要"认一次身份 + 查一次材料查看权"，10 多人同时在线时
 * 这部分会把 QPS 放大成倍数，慢在鉴权而不是业务。
 *
 * 边界（刻意的保守）：
 *  - TTL 默认 4 秒（可配，上限 30 秒），只覆盖"同一次翻阅的连续区间请求"，不影响新开的材料；
 *  - 账号启停、改密、分配关系变化时必须显式失效——权限收紧不能等 TTL 到期；
 *  - 只缓存"判定结果"，不缓存任何凭据或文件内容；缓存键里带的都是内部 id。
 */
const store = new Map();                       // key -> { value, exp }（Map 迭代序≈插入序，用于容量淘汰）
const counters = { hit: 0, miss: 0, invalidated: 0 };

const ttlMs = () => Math.min(30000, Math.max(0, config.authCache.ttlMs));

export function get(key) {
  const hit = store.get(key);
  if (!hit) { counters.miss += 1; return undefined; }
  if (hit.exp < Date.now()) { store.delete(key); counters.miss += 1; return undefined; }
  counters.hit += 1;
  return hit.value;
}

export function set(key, value, ms = ttlMs()) {
  if (ms <= 0) return value;
  if (store.size >= config.authCache.max) {
    // 容量到顶先清过期项，还满就按插入序丢最旧的（近似 LRU，够用且不引入额外依赖）
    const now = Date.now();
    for (const [k, v] of store) if (v.exp < now) store.delete(k);
    for (const k of store.keys()) { store.delete(k); break; }
    if (store.size >= config.authCache.max) store.delete(key);
  }
  store.set(key, { value, exp: Date.now() + ms });
  return value;
}

/** 按前缀失效，例如 `acc:`（某个账号）或 `view:`（全部材料查看权） */
export function invalidate(prefix) {
  let n = 0;
  for (const k of store.keys()) if (k.startsWith(prefix)) { store.delete(k); n += 1; }
  /* 记到 counters 上：原先写的是 `stats.invalidated`，而 stats 是本文件下面那个**函数**，
     等于往函数对象上挂了个没人读的属性，counters.invalidated 永远是 0——
     /api/health 的 authz.invalidated 因此恒为 0，"权限收紧有没有真的触发失效"这条只能靠猜。 */
  counters.invalidated += n;
  return n;
}

export function stats() {
  return { size: store.size, hit: counters.hit, miss: counters.miss, invalidated: counters.invalidated, ttl_ms: ttlMs() };
}

/** 测试与热重载用：清空全部 */
export function clear() { store.clear(); }
