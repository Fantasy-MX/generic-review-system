import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import config from '../config.mjs';

/**
 * 存储抽象层。业务代码只认 storageKey（相对键），不认绝对路径与桶名。
 *   local     → 落盘 storage/<key>（**当前与生产采用的就是这一支**）
 *   cloudbase → COS 对象存储（**遗留分支：使用方实测后判定不适合本系统，已不再使用**，
 *               生产一律 local。留着是因为删它等于把跑通的代码再改一遍，见 docs/04-运行与部署.md §十）
 * 两种实现的调用点完全一致（这就是当初做抽象层的目的），但**别再按 cloudbase 部署**。
 * 预览策略：local 由服务端取流接口按区间转发；对象存储那一支鉴权后 302 到私有桶签名 URL（不再使用）。
 */

const safeKey = k => {
  const n = path.posix.normalize(String(k || '')).replace(/^\/+/, '');
  if (!n || n.includes('..')) throw new Error(`非法存储键: ${k}`);
  return n;
};

const keyLocks = new Map();
/**
 * 同一存储键的进程内互斥。删除对象前必须持锁复查数据库引用，避免并发挂载/恢复
 * 与清理交错；不同键仍可并行。调用方不得在锁内做长时间外部 IO。
 */
export async function withStorageKeyLock(key, run) {
  const k = safeKey(key);
  const previous = keyLocks.get(k) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  keyLocks.set(k, current);
  await previous;
  try { return await run(); }
  finally {
    release();
    if (keyLocks.get(k) === current) keyLocks.delete(k);
  }
}

const conflictError = key => Object.assign(new Error(`存储键内容冲突：${key}`), { code: 'STORAGE_KEY_CONFLICT', storageKey: key });

function localDriver() {
  const full = k => path.join(config.storage.dir, safeKey(k));
  return {
    driver: 'local',
    async put(k, buf) {
      const key = safeKey(k);
      const p = full(key);
      const expectedSha = digest(buf);
      const matches = async () => {
        try {
          const st = await fsp.stat(p);
          if (st.size !== buf.length) return false;
          const existing = await fsp.readFile(p);
          return digest(existing) === expectedSha;
        } catch { return false; }
      };
      await fsp.mkdir(path.dirname(p), { recursive: true });
      /* 已存在的对象必须同时核对完整 sha256 与 size：旧短键可能碰撞，等长不代表同内容。 */
      if (await matches()) return key;
      /* 必须用异步写：原先是 fs.writeFileSync(p, buf)，而 node:sqlite 是同步单连接、
         整个进程只有一个事件循环——一份 300MB 的材料落盘期间（实测机械盘上可达一秒以上）
         所有在线专家的提交、预览、心跳全部停摆。 */
      /* 同目录临时文件 + link 原子创建：目标不存在时才真正落键，绝不覆盖并发写入。
         若 link 撞 EEXIST，重新读取目标并核对完整摘要；同内容视为幂等成功，等长异内容必须报冲突。 */
      const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await fsp.writeFile(tmp, buf);
        await fsp.link(tmp, p);
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => { /* 临时文件删不掉也不能盖住原错误 */ });
        if (String(e?.code || '') === 'EEXIST') {
          if (await matches()) return key;
          throw conflictError(key);
        }
        throw e;
      }
      return key;
    },
    /* 读整份文件也走异步：`readFileSync` 在 300MB 的材料上会把事件循环按住好几秒，
       而这条是被导出打包、备份校验、以及"驱动不支持流式"时的回退路径共用的——
       单机生产形态下同一进程里正有专家在翻阅别的主材料（需求 §8.6：同步热点是首要性能风险）。
       内存驻留量不变（本来就是整份读），少的是那几秒的停顿。 */
    async get(k) { return fs.existsSync(full(k)) ? fsp.readFile(full(k)) : null; },
    async exists(k) { return fs.existsSync(full(k)); },
    async remove(k) {
      const p = full(k);
      if (!fs.existsSync(p)) return;
      fs.rmSync(p);
      /* 顺手收掉空目录：暂存包按 uploads/<会话id>/package.zip 存放，删掉文件后目录会一直留着，
         一学期几百次导入就攒出一堆空壳（批量删除届次时也依赖这里保持存储目录干净） */
      try { fs.rmdirSync(path.dirname(p)); } catch { /* 目录非空或已被删，忽略 */ }
    },
    /** 返回 null 表示需要服务端转发文件流 */
    async urlFor() { return null; },
    async stat(k) {
      const p = full(k);
      if (!fs.existsSync(p)) return null;
      const st = fs.statSync(p);
      return { size: st.size, mtime: st.mtime };
    },
    /**
     * 区间流式读取：预览这类"只搬运部分字节"的场景必须走这里，
     * 不能用 get()——那会把整份文件读进内存，多人同时翻阅会成倍放大。
     */
    async stream(k, { start = 0, end = null } = {}) {
      const p = full(k);
      if (!fs.existsSync(p)) return null;
      const size = fs.statSync(p).size;
      const last = end === null || end === undefined ? size - 1 : Math.min(end, size - 1);
      if (start >= size || last < start) return null;
      return { stream: fs.createReadStream(p, { start, end: last, highWaterMark: config.http.streamChunkBytes }), size, start, end: last };
    },
    /** 按区间取字节（zip 中央目录与条目按需读取用） */
    async getRange(k, start, len) {
      const p = full(k);
      if (!fs.existsSync(p)) return null;
      const size = fs.statSync(p).size;
      const n = Math.max(0, Math.min(len, size - start));
      if (!n) return null;
      const b = Buffer.allocUnsafe(n);
      const fd = await fsp.open(p, 'r');
      let got = 0;
      try {
        while (got < n) {
          const r = await fd.read(b, got, n - got, start + got);
          if (r.bytesRead === 0) break;
          got += r.bytesRead;
        }
      } finally { await fd.close(); }
      return got === n ? b : b.subarray(0, got);
    },
    async size(k) {
      const p = full(k);
      if (!fs.existsSync(p)) return 0;
      return fs.statSync(p).size;
    },
    /* ---- 分块上传（本地实现：分片落 tmp，合并时按序串接） ---- */
    async mpCreate() {
      const uploadId = crypto.randomUUID().replace(/-/g, '');
      fs.mkdirSync(mpDir(uploadId), { recursive: true });
      return { uploadId };
    },
    async mpPut(_key, uploadId, partNumber, buf) {
      const f = mpPart(uploadId, partNumber);
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, buf);
      return { etag: crypto.createHash('md5').update(buf).digest('hex'), size: buf.length };
    },
    async mpParts(_key, uploadId, { verify = false } = {}) {
      const dir = mpDir(uploadId);
      if (!fs.existsSync(dir)) return [];
      const names = fs.readdirSync(dir).filter(n => /^part-\d+\.bin$/.test(n));
      const out = [];
      for (const n of names) {
        const number = Number(n.slice(5, -4));
        const p = path.join(dir, n);
        if (!verify) { out.push({ number, size: fs.statSync(p).size }); continue; }
        /* 合并前逐片从本地重读并计算摘要，不能只信写入回执；等长替换必须在合并前暴露。
           状态查询不传 verify，避免每次轮询都把已上传的 GB 级分片重读一遍。 */
        const buf = await fsp.readFile(p);
        out.push({ number, size: buf.length,
          etag: crypto.createHash('md5').update(buf).digest('hex'),
          sha: crypto.createHash('sha256').update(buf).digest('hex') });
      }
      return out.sort((a, b) => a.number - b.number);
    },
    /**
     * 合并分片：用一条 pipeline 串完所有分片，全程只驻留读写高水位那点缓冲。
     * 早先的写法在每个分片循环里给同一个 WriteStream 挂一次 error 监听，
     * 20 片就叠 20 个监听器（node 直接报 MaxListenersExceeded），分片越多越接近泄漏。
     */
    async mpComplete(key, uploadId, parts) {
      const p = full(key);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const sorted = [...parts].sort((a, b) => Number(a.number) - Number(b.number));
      const lost = sorted.filter(pt => !fs.existsSync(mpPart(uploadId, pt.number))).map(pt => pt.number);
      if (lost.length) throw new Error(`分片缺失：第 ${lost.slice(0, 5).join('、')} 片，请补传后重试`);
      const partChunks = async function* () {
        for (const pt of sorted) {
          const s = fs.createReadStream(mpPart(uploadId, pt.number), { highWaterMark: config.http.streamChunkBytes });
          for await (const c of s) yield c;
        }
      };
      /* **合到临时名再改名**，与 put 同一条规矩：直接往最终键写流水线，进程被杀或磁盘写满时
         键上会留下一份"半截的包"，而调用方是按"mpComplete 返回了"来推进会话状态的——
         下一次点"正式导入"读到的就是这份残缺包，解压时才炸，且已经绕过了字节校验。
         改名是原子的：要么看不到这个键，要么看到完整的一份。失败顺手清掉临时名。 */
      const tmp = `${p}.merging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await pipeline(Readable.from(partChunks()), fs.createWriteStream(tmp));
        await fsp.rename(tmp, p);
      } catch (e) {
        await fsp.rm(tmp, { force: true }).catch(() => { /* 临时文件清不掉也不能盖住原错误 */ });
        throw e;
      }
      /* 改名已经原子提交最终对象；分片目录清理是后续尽力而为的 GC。
         不能因 rm 失败推翻 mpComplete 的成功语义，否则调用方会把仍完整存在的包回退为 uploading。 */
      try { fs.rmSync(mpDir(uploadId), { recursive: true, force: true }); }
      catch { /* 最终包已可读，残留分片由过期回收/人工清理处理 */ }
      return safeKey(key);
    },
    async mpAbort(_key, uploadId) { fs.rmSync(mpDir(uploadId), { recursive: true, force: true }); },
  };
}

/* 本地分块上传的临时目录与分片路径 */
const mpDir = uploadId => path.join(config.storage.dir, '.multipart', String(uploadId).replace(/[^0-9a-f]/gi, ''));
const mpPart = (uploadId, n) => path.join(mpDir(uploadId), `part-${Number(n)}.bin`);

async function cloudbaseDriver() {
  let cos;
  try {
    const mod = await import('cos-nodejs-sdk-v5');
    const COS = mod.default?.COS ?? mod.COS;
    cos = new COS({ SecretId: config.storage.cos.secretId, SecretKey: config.storage.cos.secretKey });
  } catch {
    throw new Error('STORAGE_DRIVER=cloudbase 需先安装 cos-nodejs-sdk-v5（这一支是已判定不再使用的遗留分支，见 docs/04-运行与部署.md 末节）');
  }
  const base = { Bucket: config.storage.cos.bucket, Region: config.storage.cos.region };
  const keyOf = k => `${config.storage.cos.prefix}/${safeKey(k)}`;
  return {
    driver: 'cloudbase',
    async put(k, buf) {
      await cos.putObject({ ...base, Key: keyOf(k), Body: buf, ContentLength: buf.length });
      return safeKey(k);
    },
    async get(k) {
      try {
        const r = await cos.getObject({ ...base, Key: keyOf(k) });
        const body = r?.Body;
        if (Buffer.isBuffer(body)) return body;
        if (body && typeof body.pipe === 'function') {
          const chunks = [];
          for await (const c of body) chunks.push(c);
          return Buffer.concat(chunks);
        }
        return null;
      } catch { return null; }
    },
    async exists(k) {
      try { await cos.headObject({ ...base, Key: keyOf(k) }); return true; } catch { return false; }
    },
    async remove(k) { try { await cos.deleteObject({ ...base, Key: keyOf(k) }); } catch { /* 幂等 */ } },
    async urlFor(k) {
      const r = await cos.getObjectUrl({ ...base, Key: keyOf(k), Sign: true, Expires: config.preview.ttlSeconds });
      return r.Url;
    },
    async stat(k) {
      try {
        const r = await cos.headObject({ ...base, Key: keyOf(k) });
        return { size: Number(r.headers['content-length'] || 0), mtime: r.headers['last-modified'] };
      } catch { return null; }
    },
    /**
     * COS 侧同样按区间取数（Range 头由对象存储原生支持），返回可 pipe 的流：
     * 几十 MB 的主材料不再整块进容器内存。总长度由调用方（库中 size_bytes）给出，
     * 不去猜响应头——`content-range` 与 `x-cn-physical-size` 各家网关写法不一致，靠它算长度迟早出错。
     */
    async stream(k, { start = 0, end = null, size = null } = {}) {
      try {
        const range = end === null || end === undefined ? `bytes=${start}-` : `bytes=${start}-${end}`;
        const r = await cos.getObject({ ...base, Key: keyOf(k), Headers: { Range: range } });
        const body = r?.Body;
        if (!body || typeof body.pipe !== 'function') return null;
        const last = end === null || end === undefined
          ? (Number.isFinite(size) ? Math.max(start, size - 1) : start)
          : end;
        return { stream: body, size: Number.isFinite(size) ? size : last + 1, start, end: last };
      } catch { return null; }
    },
    async getRange(k, start, len) {
      try {
        const r = await cos.getObject({
          ...base, Key: keyOf(k), Headers: { Range: `bytes=${start}-${start + len - 1}` },
        });
        const body = r?.Body;
        if (Buffer.isBuffer(body)) return body;
        if (body && typeof body.pipe === 'function') {
          const chunks = [];
          for await (const c of body) chunks.push(c);
          return Buffer.concat(chunks);
        }
        return null;
      } catch { return null; }
    },
    async size(k) { const s = await this.stat?.(k); return s?.size || 0; },
    /* ---- 分块上传：直接用对象存储原生的 multipart，分片不落应用盘、跨实例可见 ---- */
    async mpCreate(k) {
      const r = await cos.multipartUploadInit({ ...base, Key: keyOf(k) });
      return { uploadId: r.UploadId };
    },
    async mpPut(k, uploadId, partNumber, buf) {
      const r = await cos.uploadPart({
        ...base, Key: keyOf(k), UploadId: uploadId, PartNumber: Number(partNumber),
        Body: buf, ContentLength: buf.length,
      });
      return { etag: (r && (r.ETag || r.headers?.etag)) || null, size: buf.length };
    },
    async mpParts(k, uploadId) {
      const out = [];
      let marker = 0;
      for (let page = 0; page < 20; page++) {           // 10000 片上限，分页取，防御死循环
        const r = await cos.listParts({ ...base, Key: keyOf(k), UploadId: uploadId, Marker: marker, MaxParts: 1000 });
        for (const p of (r.Parts || [])) out.push({ number: Number(p.PartNumber), size: Number(p.Size || 0), etag: p.ETag });
        if (!r.IsTruncated) break;
        marker = r.NextMarker ?? marker + (r.Parts || []).length;
        if (!r.Parts || !r.Parts.length) break;
      }
      return out.sort((a, b) => a.number - b.number);
    },
    async mpComplete(k, uploadId, parts) {
      await cos.completeMultipartUpload({
        ...base, Key: keyOf(k), UploadId: uploadId,
        Parts: [...parts].sort((a, b) => a.number - b.number).map(p => ({ PartNumber: Number(p.number), ETag: p.etag })),
      });
      return safeKey(k);
    },
    async mpAbort(k, uploadId) {
      try { await cos.abortMultipartUpload({ ...base, Key: keyOf(k), UploadId: uploadId }); } catch { /* 幂等 */ }
    },
  };
}

let _storage = null;
export async function getStorage() {
  if (_storage) return _storage;
  _storage = config.storage.driver === 'cloudbase' ? await cloudbaseDriver() : localDriver();
  return _storage;
}

/** <届次>/<评审对象>/<类型>-v<版本>-<完整sha256>.<ext>：内容寻址，天然支持"只增不覆盖"。
 * 只约束新键；数据库里的历史短键仍按原字符串读取，不迁移、不重写。 */
export function buildKey({ batchId, projectId, kind, verNo, ext, hash }) {
  const e = String(ext || 'bin').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
  const sha = String(hash || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error('buildKey 需要完整的 64 位 sha256');
  return path.posix.join(String(batchId), String(projectId), `${kind}-v${verNo}-${sha}.${e}`);
}

export const extOf = fileName => (/\.([A-Za-z0-9]+)$/.exec(String(fileName || ''))?.[1] || '').toLowerCase();

/** 浏览器可原生内联渲染的类型 */
export const INLINE_EXT = new Set(['pdf', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'txt', 'bmp']);
/** 需要 PDF 伴生文件才能在线预览的类型 */
export const CONVERT_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'wps']);

export const mimeOf = ext => ({
  pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', txt: 'text/plain; charset=utf-8', bmp: 'image/bmp', zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}[ext] || 'application/octet-stream');

export const digest = buf => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * 分块异步 sha256：结果与 `digest()` **逐字节相同**，区别只在它会主动让出事件循环。
 *
 * 为什么必须有这个：`crypto.createHash().update(大缓冲)` 是同步的，而本进程是
 * 单事件循环 + node:sqlite 同步单连接——一次同步哈希就把所有在线专家一起冻住。
 * 本机实测（Node 26 / 开启 SHA-NI）：
 *   50MB  → 同步耗时 102ms，事件循环最大停顿 102ms
 *   300MB → 同步耗时 609ms，事件循环最大停顿 610ms（分块后同一份数据最大停顿 33ms）
 * 单材料上限提到 300MB 之后，这个停顿从"可忽略"变成"上传一份材料，全场卡半秒"。
 * 分块粒度 8MB：每块的同步哈希约 16ms，落在一次请求往返的量级里，感知不到。
 */
export const DIGEST_CHUNK_BYTES = 8 * 1024 * 1024;
export async function digestAsync(buf, chunk = DIGEST_CHUNK_BYTES) {
  if (!buf) return digest(buf);
  /* 小文件不值得分块：让出循环本身的开销比省下的阻塞更贵 */
  if (buf.length <= chunk) return digest(buf);
  const h = crypto.createHash('sha256');
  for (let i = 0; i < buf.length; i += chunk) {
    h.update(buf.subarray(i, Math.min(i + chunk, buf.length)));
    await new Promise(r => setImmediate(r));
  }
  return h.digest('hex');
}
