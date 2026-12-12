/**
 * 材料预览的本地字节缓存（IndexedDB）。
 *
 * 为什么放在 IndexedDB 而不是内存变量或 sessionStorage：
 *   · 预览可能是**新窗口**（`window.open` 成功时）也可能是**页内遮罩 iframe**（被拦截时），
 *     两种形态是两个独立文档；同一来源的 IndexedDB 却能被它们共用，退出再进也还在。
 *   · sessionStorage 只能存字符串、配额约 5MB，放不下一份 12MB 的主材料。
 *   · 内存 Map 会随父页面刷新即失效，而且新窗口根本读不到父页面的内存。
 *
 * 缓存键带**查看人 + 版本号 + 内容指纹**三样：
 *   · 查看人：同一台公用电脑换人登录时不能读到上一位专家的缓存（退出登录时还会整体清空）。
 *   · 版本号：材料改版会生成新的 `material_version`，键不同自然不命中。
 *   · 内容指纹（`content_tag`，服务端下发）：同一个版本行被换掉字节时版本号不变——
 *     批量导入的「同名覆盖」正是改写当前那一版（`replaceCurrentVersion`）。
 *     2026-10-22 交叉复核第 3 条指出：这一格原先放的是**字节数**，而"长度相同、内容不同"
 *     完全做得到，那时键一模一样、浏览器就一直端出旧那份文件。指纹取的是存储键的摘要，
 *     存储键按内容寻址，所以内容一变指纹就变；长度不进键（它本来就不该当内容标识）。
 *   前两者保证"是同一个人看的同一版本"，第三条保证"就是这个字节的这一版"。
 *
 * **它只是一份浏览器缓存，不是权限的替代**：取字节这一步仍然要服务端票据（首次打开时），
 * 缓存只避免"同一份材料在同一台机器上被反复下载"。票据/权限的收紧只影响下一次取数，
 * 已缓存的字节在本地保留到被挤出、过期或退出登录——这是用户明确要的取舍，
 * 写法与界面上都不宣称"缓存也受权限实时约束"。
 *
 * 任何失败（无痕模式禁用 IndexedDB、配额不足、浏览器清理）都必须**静默退回网络取数**，
 * 缓存是优化，不是功能依赖。
 */

const DB_NAME = 'grs-preview-cache';
const STORE = 'blobs';
/** v3：有效期改为绝对 expires_at，last_used 独立供 LRU；命中不再延长 12 小时有效期。 */
const DB_VER = 3;
/** 缓存在浏览器里保留多久：从写入时刻起算，命中只更新 last_used，不延长 expires_at。 */
const TTL_MS = 12 * 3600 * 1000;

let dbPromise = null;
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);   // 老浏览器/极端环境
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = ev => {
        const db = req.result;
        const tx = ev.target.transaction;
        if (!db.objectStoreNames.contains(STORE)) {
          const os = db.createObjectStore(STORE, { keyPath: 'key' });
          os.createIndex('expiresAt', 'expires_at');
          os.createIndex('lastUsed', 'last_used');
          os.createIndex('versionId', 'versionId');
        } else {
          const store = tx.objectStore(STORE);
          /* v1 的键带字节数，升级后永远不会命中；公用电脑上的材料字节不清留着没有意义。 */
          if (ev.oldVersion < 2) store.clear();
          else {
            /* v2 的 at 既是创建时间又是滑动 LRU 时间；升级时固定为 at+TTL，之后不再滑动。 */
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (!cursor) return;
              const rec = { ...cursor.value };
              const at = Number(rec.at) || Date.now();
              delete rec.at;
              rec.expires_at = Number.isFinite(Number(rec.expires_at)) ? Number(rec.expires_at) : at + TTL_MS;
              rec.last_used = Number.isFinite(Number(rec.last_used)) ? Number(rec.last_used) : at;
              cursor.update(rec);
              cursor.continue();
            };
          }
          if (!store.indexNames.contains('expiresAt')) store.createIndex('expiresAt', 'expires_at');
          if (!store.indexNames.contains('lastUsed')) store.createIndex('lastUsed', 'last_used');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return dbPromise;
}

/** 键：查看人 + 版本 + 内容指纹。`hash` 缺失（服务端没下发）时退回字节数，
 *  至少不比旧版差；但退回值不该被当成默认写法——正常路径永远带 hash。 */
const keyOf = ({ viewer, versionId, hash, bytes }) => `${viewer || ''}`
  + `\u0000${versionId}\u0000${hash ? `h${hash}` : `b${Number(bytes) || 0}`}`;

const reqP = req => new Promise(resolve => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => resolve(null);
});

/** 取一份缓存；未命中/过期/不可用都返回 null（调用方一律退回网络） */
export async function cacheGet(meta) {
  try {
    const db = await openDb();
    if (!db) return null;
    const key = keyOf(meta);
    const rec = await reqP(db.transaction(STORE, 'readonly').objectStore(STORE).get(key));
    if (!rec || !rec.blob) return null;
    const now = Date.now();
    const expiresAt = Number(rec.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) { await cacheDropKey(key); return null; }
    /* 命中只更新 LRU 的 last_used；expires_at 保持不变，频繁阅读不会把缓存无限续期。 */
    await reqP(db.transaction(STORE, 'readwrite').objectStore(STORE).put({ ...rec, last_used: now }));
    return rec.blob;
  } catch { return null; }
}

async function cacheDropKey(key) {
  try { const db = await openDb(); if (db) db.transaction(STORE, 'readwrite').objectStore(STORE).delete(key); } catch { /* 清不掉不影响读取 */ }
}

/** 存一份缓存；`capBytes` 为 0 或写入失败时什么都不做（绝不抛给调用方） */
export async function cachePut(meta, blob, capBytes) {
  try {
    const cap = Number(capBytes) || 0;
    if (!blob || cap <= 0) return false;
    if (blob.size > cap) return false;                  // 单份就超过总容量：存了也会立刻被自己挤掉
    const db = await openDb();
    if (!db) return false;
    const now = Date.now();
    const rec = { key: keyOf(meta), viewer: meta.viewer || '', versionId: meta.versionId || '', bytes: Number(meta.bytes) || blob.size,
      expires_at: now + TTL_MS, last_used: now, blob };
    await reqP(db.transaction(STORE, 'readwrite').objectStore(STORE).put(rec));
    await evict(db, cap);
    return true;
  } catch { return false; }
}

/** 按"最久没用"逐个淘汰，直到总量回到上限内（同一份材料只有一条记录，条目数通常是个位到几十） */
async function evict(db, capBytes) {
  const all = await reqP(db.transaction(STORE, 'readonly').objectStore(STORE).getAll());
  if (!all || !all.length) return;
  const now = Date.now();
  const drop = [];
  const live = [];
  let total = 0;
  for (const rec of all) {
    const expiresAt = Number(rec.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) drop.push(rec.key);
    else {
      live.push(rec);
      total += Number(rec.bytes) || 0;
    }
  }
  /* LRU 只看 last_used；有效期已过的记录先删，不占用容量。 */
  live.sort((a, b) => (Number(a.last_used) || 0) - (Number(b.last_used) || 0));
  for (const rec of live) {
    if (total <= capBytes) break;
    drop.push(rec.key);
    total -= Number(rec.bytes) || 0;
  }
  if (!drop.length) return;
  const tx = db.transaction(STORE, 'readwrite');
  const os = tx.objectStore(STORE);
  for (const key of drop) os.delete(key);
}

/** 退出登录时整体清空：公用电脑上不能把上一位专家看过的材料留在下一位的浏览器里 */
export async function cacheClear() {
  try { const db = await openDb(); if (db) db.transaction(STORE, 'readwrite').objectStore(STORE).clear(); } catch { /* 清不掉就算了，下次会按查看人键隔离 */ }
}

/** 某一版本的所有缓存（材料改版后前端可以顺手清，服务端不强求） */
export async function cacheDrop(versionId) {
  try {
    const db = await openDb();
    if (!db) return;
    const idx = db.transaction(STORE, 'readwrite').objectStore(STORE).index('versionId');
    const keys = await reqP(idx.getAllKeys(IDBKeyRange.only(versionId)));
    if (!keys || !keys.length) return;
    const tx = db.transaction(STORE, 'readwrite');
    const os = tx.objectStore(STORE);
    for (const k of keys) os.delete(k);
  } catch { /* 同上 */ }
}

/** 自检/浏览器真点用：{ entries, bytes }（取不到时返回 null，不抛） */
export async function cacheStats() {
  try {
    const db = await openDb();
    if (!db) return null;
    const all = await reqP(db.transaction(STORE, 'readonly').objectStore(STORE).getAll());
    return { entries: (all || []).length, bytes: (all || []).reduce((n, r) => n + (Number(r.bytes) || 0), 0) };
  } catch { return null; }
}
