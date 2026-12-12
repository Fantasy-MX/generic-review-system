import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

/* VACUUM INTO 在独立线程的独立连接上跑（不能走主连接的 FIFO 队列，否则整库复制会把在线请求全堵住）。
   代价是这条连接默认 busy_timeout=0：库外有进程持锁时它不会等，直接回一个 lock/busy 错误，
   备份就记一次"失败"。这里按主连接同一套口径设置等待与重试。 */
const busyMs = Math.max(0, Number(workerData.busyTimeoutMs) || 2000);
const retries = Math.max(0, Number(workerData.busyRetries) || 3);
const baseMs = Math.max(10, Number(workerData.retryBaseMs) || 60);
const isBusy = e => /database is locked|resource is locked|result code 5/i.test(String(e?.message || e));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let probe = null;
try {
  for (let attempt = 0; ; attempt++) {
    try {
      probe = new DatabaseSync(workerData.dbFile);
      probe.exec(`PRAGMA busy_timeout=${busyMs}`);
      const target = String(workerData.target).replace(/'/g, "''");
      probe.exec(`VACUUM INTO '${target}'`);
      break;
    } catch (e) {
      try { probe?.close(); } catch { /* 已关闭 */ }
      probe = null;
      if (!isBusy(e) || attempt >= retries) throw e;
      await sleep(baseMs * (2 ** attempt));
    }
  }
  parentPort.postMessage({ ok: true });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message || e) });
} finally {
  try { probe?.close(); } catch { /* 已关闭 */ }
}
