import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import config from '../config.mjs';
import { getStorage } from './storage.mjs';

/**
 * 备份仓（backup store）：一份备份就是仓里 `backups/<备份号>/` 前缀下的一组对象。
 *
 * 备份仓必须是一个**独立、持久、可整份取走**的位置：它要是和应用的临时位置混在一起，
 * "备份"就会在最需要它的时候恰好不存在。所以接口下面有两种实现：
 *   fs      本地目录（BACKUP_DIR）——**当前与生产采用的就是这一支**（必须与库文件同分区，见 capability）
 *   object  对象存储前缀（backups/）——遗留分支，已判定不再使用，且它不支持一键回退
 * 材料存储与备份仓是两回事：换 STORAGE_DRIVER 不改变"备份怎么找回来"这件事，
 * 但备份仓形态决定了能不能做真正的一键回退（见 services/backup.mjs 的 capability）。
 *
 * 所有写入都是流式的：一份 GB 级的材料目录备份过去，进程里只驻留读写高水位那点缓冲。
 */

const safeRel = k => {
  const n = path.posix.normalize(String(k || '')).replace(/^\/+/, '');
  if (!n || n.includes('..')) throw new Error(`非法备份键: ${k}`);
  return n;
};

const shaOf = async stream => {
  const h = crypto.createHash('sha256');
  for await (const chunk of stream) h.update(chunk);
  return h.digest('hex');
};

/** 流、数组、单块 Buffer 都能喂进来；不用 Readable.isDataPipe（并非所有 Node 版本都有） */
const asIterable = src => (src && typeof src[Symbol.asyncIterator] === 'function' ? src : Readable.from(src));

function fsStore(dir) {
  const full = k => path.join(dir, safeRel(k));
  return {
    kind: 'fs',
    location: dir,
    /** 能按前缀整目录删（对象仓做不到，调用方据此决定是"删前缀"还是"按清单逐个删"） */
    supportsPrefixRemove: true,
    /** fs 仓能给 SQLite 一个真实文件路径（VACUUM INTO 与恢复都要落盘） */
    localPath: full,
    /**
     * 落盘中转位置：**必须与仓本身同盘**（就放在 backups/.stage 下）。
     * 早先用 os.tmpdir()，Windows 上项目目录在 D: 而临时目录在 C: 时，
     * VACUUM INTO 的产物 rename 进仓直接 EXDEV: cross-device link not permitted
     * ——每一次备份都失败，而测试里备份仓与临时目录同在 C: 所以从没暴露。
     */
    stagePath: name => path.join(dir, '.stage', name),
    async ensureDir(k) { await fsp.mkdir(path.dirname(full(k)), { recursive: true }); },
    async write(k, data) {
      const p = full(k);
      await fsp.mkdir(path.dirname(p), { recursive: true });
      const tmp = `${p}.part`;
      // 先写 .part 再 rename：中途崩溃不会留下一个"看着在、其实半截"的备份
      await pipeline(Readable.from(asIterable(data)), fs.createWriteStream(tmp));
      await fsp.rename(tmp, p);
      const st = await fsp.stat(p);
      return { size: st.size };
    },
    async writeBuf(k, buf) { return this.write(k, [buf]); },
    async read(k) { try { return await fsp.readFile(full(k)); } catch { return null; } },
    async stream(k) {
      if (!fs.existsSync(full(k))) return null;
      return { stream: fs.createReadStream(full(k), { highWaterMark: config.http.streamChunkBytes }), size: fs.statSync(full(k)).size };
    },
    async exists(k) { return fs.existsSync(full(k)); },
    async size(k) { try { return (await fsp.stat(full(k))).size; } catch { return 0; } },
    async sha256(k) { const s = await this.stream(k); return s ? shaOf(s.stream) : null; },
    /** 列出前缀下的全部对象：fs 仓能真列，所以"清单外多出来的文件"也能被发现 */
    async list(prefix = '') {
      const base = path.join(dir, safeRel(prefix || '.'));
      const out = [];
      if (!fs.existsSync(base)) return out;
      const walk = async (p, rel) => {
        for (const e of await fsp.readdir(p, { withFileTypes: true })) {
          const abs = path.join(p, e.name);
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) await walk(abs, r);
          else if (e.isFile()) out.push({ key: path.posix.join(prefix ? safeRel(prefix) : '', r), size: (await fsp.stat(abs)).size });
        }
      };
      await walk(base, '');
      return out.sort((a, b) => (a.key < b.key ? -1 : 1));
    },
    async remove(k) { try { await fsp.rm(full(k), { force: true }); } catch { /* 幂等 */ } },
    async removePrefix(prefix) {
      const p = path.join(dir, safeRel(prefix));
      if (fs.existsSync(p)) await fsp.rm(p, { recursive: true, force: true });
      /* 顺手收掉空的父目录，备份号多了不在 backups/ 下面攒空壳——但**只收仓根以下那一层**：
         仓根自己（backups/）被删掉的话，下一次写入前要重新 mkdir，而并发进行中的另一份备份
         可能正好卡在"目录刚被删、还没建回来"的那一刻。 */
      try {
        const parent = path.dirname(p);
        if (path.resolve(parent) !== path.resolve(dir)) {
          const left = await fsp.readdir(parent);
          if (!left.length) await fsp.rmdir(parent);
        }
      } catch { /* 非空即跳过 */ }
    },
    /**
     * 把本地临时文件收进仓里（VACUUM INTO 的产物就是这么进仓的，不经过内存）。
     * 同盘走 rename（原子）；万一源与仓不在同一分区（备份仓被指到别的盘、或调用方传了外部路径），
     * rename 会 EXDEV——这时退回"复制到新 .part 再原子改名 + 删源文件"，绝不因为跨盘直接失败。
     */
    async renameFromTo(fromAbs, toKey) {
      const p = full(toKey);
      await fsp.mkdir(path.dirname(p), { recursive: true });
      try {
        await fsp.rename(fromAbs, p);
      } catch (e) {
        if (e?.code !== 'EXDEV') throw e;
        const part = `${p}.part`;
        await pipeline(fs.createReadStream(fromAbs, { highWaterMark: config.http.streamChunkBytes }), fs.createWriteStream(part));
        await fsp.rename(part, p);
        try { await fsp.rm(fromAbs, { force: true }); } catch { /* 源文件留下也只是占临时空间 */ }
      }
      return { size: (await fsp.stat(p)).size };
    },
  };
}

/**
 * 对象仓：键前缀 `backups/`，读写复用材料存储驱动（含分块上传）。
 * list() 只返回"清单里有的"——所以对象仓的完整性校验是 manifest 驱动的：
 * 逐个核对大小与指纹，而不是扫描整个前缀（COS 列举要翻页且与桶内其他对象混在一起，代价不值）。
 */
async function objectStore() {
  const storage = await getStorage();
  const pfx = `${String(config.backup.objectPrefix || 'backups').replace(/^\/+|\/+$/g, '')}/`;
  const key = k => `${pfx}${safeRel(k)}`;
  return {
    kind: 'object',
    location: `${storage.driver}:${config.storage.cos.bucket || config.storage.dir}/${pfx}`,
    localPath: null,                    // 对象仓没有本地路径：需要落盘时先取到临时文件
    /** 对象仓的落盘中转只能借系统临时目录（写完分片就删，不与仓同盘也无 rename 需求） */
    stagePath: name => path.join(os.tmpdir(), name),
    async write(k, data) {
      // 分块上传：8MB 一片，内存占用与备份体积无关
      const partSize = Math.max(1024 * 1024, config.upload.chunkMaxBytes);
      const { uploadId } = await storage.mpCreate(key(k));
      const parts = [];
      let buf = Buffer.alloc(0);
      let n = 0;
      let total = 0;
      try {
        for await (const chunk of asIterable(data)) {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= partSize) {
            const part = buf.subarray(0, partSize);
            buf = buf.subarray(partSize);
            n += 1;
            const r = await storage.mpPut(key(k), uploadId, n, part);
            parts.push({ number: n, etag: r.etag, size: part.length });
            total += part.length;
          }
        }
        if (buf.length) {
          n += 1;
          const r = await storage.mpPut(key(k), uploadId, n, buf);
          parts.push({ number: n, etag: r.etag, size: buf.length });
          total += buf.length;
        }
        if (!parts.length) { await storage.mpAbort(key(k), uploadId); await storage.put(key(k), Buffer.alloc(0)); return { size: 0 }; }
        await storage.mpComplete(key(k), uploadId, parts);
      } catch (e) {
        try { await storage.mpAbort(key(k), uploadId); } catch { /* 清理失败不掩盖原错误 */ }
        throw e;
      }
      return { size: total };
    },
    async writeBuf(k, buf) { return this.write(k, [buf]); },
    async read(k) { return storage.get(key(k)); },
    async stream(k) { return storage.stream(key(k)); },
    exists: k => storage.exists(key(k)),
    size: k => storage.size(key(k)),
    async sha256(k) { const s = await this.stream(k); return s ? shaOf(s.stream) : null; },
    async list() { return null; },       // 对象仓不做前缀扫描，见上方注释
    remove: k => storage.remove(key(k)),
    /**
     * 对象仓不能整前缀删（不扫前缀，见上方 list 注释），所以 removePrefix 在这里是**明确不可用**的：
     * 调用方必须走 services/backup.mjs 的 purgeBackupContents()，按 manifest + 已写键逐个删。
     * 写成静默空操作的话，删除备份与保留清理都会把"库里标成已清理、桶里对象一个没动"当成成功。
     */
    supportsPrefixRemove: false,
    async removePrefix() { throw new Error('对象仓不支持按前缀整删，请按清单逐个删除对象'); },
    async renameFromTo() { throw new Error('对象仓不支持本地改名，请先写入目标键'); },
  };
}

let cached = null;
/** 备份仓选哪种：显式配置优先，否则云存储用对象仓、本地用文件仓 */
export async function openBackupStore(force) {
  const want = String(force || config.backup.store || '').toLowerCase();
  const auto = config.storage.driver === 'cloudbase' ? 'object' : 'fs';
  const kind = want || auto;
  if (kind === 'object') { cached = await objectStore(); return cached; }
  if (kind !== 'fs') throw new Error(`备份仓形态只支持 fs 或 object，当前配置是「${want}」`);
  fs.mkdirSync(config.backup.dir, { recursive: true });
  cached = fsStore(config.backup.dir);
  return cached;
}

export function backupKey(id, rel) { return `${String(id)}/${safeRel(rel)}`; }
