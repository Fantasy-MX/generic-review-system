/**
 * 大文件材料包：分片上传器 + 导入作业推进器（需求 §5.2）
 *
 * 浏览器端为什么必须分片：一个 2GB 的材料包用一次 form 提交，
 *   · 请求体超过网关上限直接 413，超过 multer 上限服务端 500；
 *   · 中途断网就得整包重传；
 *   · 上传进度只有一个"转圈"，管理员无法判断还剩多久。
 * 这里按 chunk 切片、少量并发、逐片带 sha256，失败只重那一片；
 * 会话 id 由服务端按 届次+类型+整包 SHA 找回（浏览器支持 WebCrypto 时）；
 * 页面刷新、崩溃、换浏览器都能续传，只补缺失分片。非安全上下文无法计算 SHA 时，
 * 服务端会新建会话而不是按文件名冒险复用。
 *
 * 导入作业同理拆成"客户端驱动的分批推进"：每批一个请求、有条数与毫秒双上限，
 * 因此单请求耗时与包大小无关，进度与失败清单都是服务端数据库里的真值。
 */
import { api } from './api.js';

const MAX_PART_RETRY = 3;
const DEFAULT_CONCURRENCY = 3;

let limitsCache = null;
/** 服务端把分片上限、单包上限、批次数上限都做成配置，前端不写死数值 */
export async function fetchLimits(force = false) {
  if (limitsCache && !force) return limitsCache;
  const d = await api.get('/api/import/limits');
  limitsCache = d.limits || {};
  return limitsCache;
}

/**
 * 断点续传靠服务端：POST /api/uploads 用 届次+类型+整包 SHA 找回未完成会话。
 * 返回 missing 清单，前端只补那几片。因此换浏览器、清空缓存、页面崩溃都不影响续传，
 * 前端不写 localStorage（隐私模式下会静默失效，反而更不可靠）。
 */

/** 分片大小：既不超过服务端上限，也不制造上千个分片（小包切成 50 片左右，进度才平滑） */
export function pickChunkSize(size, limits) {
  const max = Number(limits.chunkMaxBytes) || 8 * 1024 * 1024;
  const min = Number(limits.chunkMinBytes) || 64 * 1024;
  const want = Math.floor(size / 50);
  return Math.max(min, Math.min(max, size <= max ? Math.max(min, want) : max));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function fmtRate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  const mb = bps / 1048576;
  return mb >= 1 ? `${mb.toFixed(1)} MB/s` : `${(bps / 1024).toFixed(0)} KB/s`;
}
function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  if (sec < 60) return `${Math.round(sec)} 秒`;
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
export const fmtProgressLine = p => {
  if (!p) return '';
  if (p.phase === 'upload') return `上传 ${p.doneParts}/${p.totalParts} 片 · ${p.percent.toFixed(1)}% · ${fmtRate(p.rateBps)} · 剩余 ${fmtEta(p.remainingSec)}`;
  if (p.phase === 'merge') return '服务端合并分片中…';
  if (p.phase === 'plan') return '解析材料包目录并生成挂接计划…';
  if (p.phase === 'advance') return `已导入 ${p.settled}/${p.total} 条${p.failed ? ` · 失败 ${p.failed} 条` : ''} · ${p.percent.toFixed(1)}%`;
  if (p.phase === 'finish') return '收尾核对与清理暂存包…';
  return '';
};

/**
 * 分片上传一个包，返回已合并的会话。
 * @param {{batchId:string, file:File, mode?:string, onProgress?:Function, shouldStop?:Function, concurrency?:number}} opt
 */
export async function uploadPackage(opt) {
  const { batchId, file, mode = 'materials_package', onProgress = () => {}, shouldStop = () => false } = opt;
  const limits = await fetchLimits();
  if (Number(file.size) > Number(limits.packageMaxBytes)) {
    throw new Error(`单个包最大 ${(Number(limits.packageMaxBytes) / 1073741824).toFixed(1)}GB，当前包 ${(file.size / 1073741824).toFixed(2)}GB，请拆分成多个压缩包后分批导入`);
  }
  const chunkSize = pickChunkSize(file.size, limits);
  const hashable = !(typeof crypto === 'undefined' || !crypto.subtle);
  /* 续传身份用“有序分片 SHA 清单”的指纹：逐片读取，不会把 GB 级整包塞进浏览器内存；
     同一个清单代表每个字节区间的内容都相同，比文件名+大小可靠。 */
  const partHashes = [];
  if (hashable) {
    for (let n = 1; n <= Math.ceil(file.size / chunkSize); n += 1) {
      partHashes.push(await sha256Of(file.slice(Math.min(file.size, (n - 1) * chunkSize), Math.min(file.size, n * chunkSize))));
    }
  }
  /* 单片指纹取不到（digest 失败/内存不足）时整份清单不可用：
     服务端会校验清单与分片数、格式，残缺清单会被 400 挡下，此时按"无清单"新建会话。 */
  const shaList = hashable && partHashes.length === Math.ceil(file.size / chunkSize) && partHashes.every(h => h) ? partHashes : null;

  const s0 = await api.post('/api/uploads', {
    batch_id: batchId, mode, file_name: file.name, size_bytes: file.size, chunk_size: chunkSize,
    part_sha256: shaList || undefined,
  });
  const sid = s0.id;
  /* 服务端可能因为"同一个包之前传过一半"直接返回旧会话：分片大小以服务端为准 */
  const chunk = Number(s0.chunk_size) || chunkSize;
  const parts = Math.ceil(file.size / chunk);
  const have = new Set((s0.received || []).map(Number));
  if (s0.status === 'merged') { onProgress({ phase: 'merge', reusedMerged: true }); return { session: s0, uploadId: sid, resumed: true }; }

  const sentBytes = [...have].reduce((n, k) => n + partBytes(file, chunk, k), 0);
  const st = { doneParts: have.size, sentBytes, startedAt: Date.now(), lastTick: 0 };
  const report = extra => {
    const elapsed = (Date.now() - st.startedAt) / 1000;
    const rateBps = elapsed > 0.5 ? (st.sentBytes - sentBytes) / elapsed : 0;
    const percent = file.size ? Math.min(100, st.sentBytes * 100 / file.size) : 100;
    onProgress({
      phase: 'upload', percent, doneParts: st.doneParts, totalParts: parts,
      sentBytes: st.sentBytes, totalBytes: file.size, rateBps,
      remainingSec: rateBps > 0 ? (file.size - st.sentBytes) / rateBps : 0,
      reused: !!s0.reused, missingAtStart: (s0.missing || []).length, ...extra,
    });
  };
  report();

  const queue = [];
  for (let n = 1; n <= parts; n++) if (!have.has(n)) queue.push(n);
  const concurrency = Math.max(1, Math.min(6, Number(opt.concurrency) || DEFAULT_CONCURRENCY));
  const failures = [];
  let stopped = false;

  const worker = async () => {
    while (queue.length) {
      if (stopped || shouldStop()) { stopped = true; return; }
      const n = queue.shift();
      const body = file.slice(Math.min(file.size, (n - 1) * chunk), Math.min(file.size, n * chunk));
      let declaredSha = partHashes[n - 1] || '';
      let attempt = 0;
      for (;;) {
        attempt += 1;
        try {
          await fetchPart(sid, n, body, declaredSha);
          st.doneParts += 1; st.sentBytes += body.size;
          if (Date.now() - st.lastTick > 200) { st.lastTick = Date.now(); report(); }
          break;
        } catch (e) {
          if (shouldStop() || /会话已超时|不能再接收|重新发起/.test(String(e.message))) { stopped = true; failures.push({ part: n, error: e.message }); report(); return; }
          if (attempt >= MAX_PART_RETRY) { failures.push({ part: n, error: e.message }); stopped = true; report(); return; }
          await sleep(500 * Math.pow(3, attempt - 1));        // 网络抖动：0.5s / 1.5s / 4.5s 退避后再试那一片
        }
      }
    }
    report();
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length || 1) }, worker));
  report();
  if (failures.length) {
    const f = failures[0];
    throw new Error(`第 ${f.part} 片上传失败：${f.error}（已传的分片保留在服务端，重新点击「① 上传并解析」从断点继续）`);
  }
  if (stopped) throw new Error('上传已中断：已传分片保留在服务端，重新点击「① 上传并解析」即可从断点继续');

  onProgress({ phase: 'merge', percent: 100, doneParts: parts, totalParts: parts });
  const merged = await api.post(`/api/uploads/${sid}/complete`, {});
  return { session: merged, uploadId: sid, resumed: !!s0.reused, parts };
}

function partBytes(file, chunk, n) {
  const start = Math.min(file.size, (n - 1) * chunk);
  const end = Math.min(file.size, n * chunk);
  return end - start;
}

async function fetchPart(sid, n, blob, sha) {
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (sha) headers['X-Part-Sha256'] = sha;
  const res = await fetch(`/api/uploads/${sid}/parts/${n}`, { method: 'PUT', body: blob, credentials: 'same-origin', headers });
  if (!res.ok) {
    let msg = `第 ${n} 片上传失败（${res.status}）`;
    let data = null;
    try { data = await res.json(); msg = data.message || msg; } catch { /* 网关返回非 JSON 时用状态码 */ }
    const e = new Error(msg);
    e.status = res.status; e.data = data;
    throw e;
  }
  return res.json();
}

async function sha256Of(blob) {
  try {
    const buf = await blob.arrayBuffer();
    const d = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(d)].map(x => x.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }              // 非安全上下文（http + 局域网 IP）没有 subtle：跳过逐片指纹，仍按序号续传
}

/** 放弃本次上传：让服务端 abort 掉分块上传并清掉暂存分片 */
export async function abortUpload(sid) {
  try { if (sid) await api.del(`/api/uploads/${sid}`); } catch { /* 已合并或已清理 */ }
}

/** 找回本届次未完成的上传（进入页面时提示"上次没传完"） */
export async function findResumable(batchId) {
  try {
    const d = await api.get('/api/uploads', { batch_id: batchId });
    return (d.sessions || []).filter(s => s.status === 'uploading');
  } catch { return []; }
}

/**
 * 建立导入作业（解析计划）。计划阶段不写任何材料版本，可以先给管理员看清楚再确认。
 */
export async function planImportJob(batchId, uploadId) {
  return api.idem('/api/import/jobs', { batch_id: batchId, upload_id: uploadId });
}

/**
 * 客户端驱动分批推进：一批一个请求，直到全部落定或被叫停。
 * fileOverwrite 只在第一请求带上：同名文件的覆盖方式在服务端记一次就固定下来，
 * 每批都重发反而会出现"后半截换了口径"的说不清状态。
 * @param {{jobId:string, onProgress?:Function, shouldStop?:Function, batch?:number, budgetMs?:number, fileOverwrite?:string}} opt
 */
export async function advanceImportJob(opt) {
  const { jobId, onProgress = () => {}, shouldStop = () => false, budgetMs, fileOverwrite } = opt;
  const limits = await fetchLimits();
  const batch = Math.max(1, Math.min(Number(limits.maxBatch) || 20, Number(opt.batch) || 20));
  let rounds = 0, lastSettled = -1, last = null;
  for (;;) {
    const body = { limit: batch, budget_ms: budgetMs || limits.budgetMs || 12000 };
    if (rounds === 0 && fileOverwrite) body.file_overwrite = fileOverwrite;
    const d = await api.post(`/api/import/jobs/${jobId}/advance`, body);
    last = d; rounds += 1;
    const p = d.progress || {};
    onProgress({
      phase: 'advance', jobId, job: d, rounds, batch,
      settled: p.items_settled || 0, total: p.items_total || 0,
      percent: Number(p.percent) || 0, failed: d.failed_items || (d.by_status || {}).failed || 0,
      bytes: p.bytes_settled || 0,
    });
    if (d.finished) break;
    if ((p.items_total || 0) === (p.items_settled || 0)) break;
    /* 一批下来 settled 没有任何前进：说明剩下的都是失败项（服务端会停在 failed 不再回队），停止死循环 */
    if ((p.items_settled || 0) === lastSettled && !d.processed) break;
    lastSettled = p.items_settled || 0;
    if (shouldStop()) break;
    if (rounds > 500) break;
  }
  return last;
}

export const retryImportJob = jobId => api.post(`/api/import/jobs/${jobId}/retry`, {});
export const finishImportJob = jobId => api.post(`/api/import/jobs/${jobId}/finish`, {});
export const cancelImportJob = (jobId, reason) => api.post(`/api/import/jobs/${jobId}/cancel`, { reason });
export const getImportJob = jobId => api.get(`/api/import/jobs/${jobId}`);
