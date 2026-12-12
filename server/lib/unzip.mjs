/**
 * 极简 ZIP 读取器（零依赖）。用于"评审材料包"批量导入：解出压缩包内的目录结构与文件字节。
 * 支持 store(0) 与 deflate(8) 两种方法，deflate 走 node:zlib。
 * 不支持加密条目与 zip64（单个包 4GB 内、不加密即可，符合评审材料打包场景）。
 *
 * 两种打开方式：
 *   readZip(buffer)      旧接口，小包（xlsx 附件、单份材料）用；read() 现在返回 Promise，调用点统一 await。
 *   openFileZip(path)    大包专用：只把中央目录读进内存，条目压缩字节按固定小块从磁盘位置读。
 *   openStorageZip(...)  对象存储版：按固定小块取区间，不整包进内存。
 *
 * 目录声明值一律不可信：先核 EOCD/目录边界与独立目录上限，再精确读取；条目本地头、
 * 压缩区间及实际解压输出也都按包边界和配置上限复核。任何超限/损坏都明确报错，不做静默截断。
 */
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import config from '../config.mjs';
import { badRequest } from './errors.mjs';

const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const SIG_EOCD = 0x06054b50;
const MB = 1024 * 1024;
/** 压缩输入与实际解压输出都按小块推进，绝不按包内 compSize/uncompSize 一次分配。 */
const IO_CHUNK_BYTES = 64 * 1024;

/** 条目名解码：标志位第 11 位为语言编码标志，置位则 UTF-8 */
function decodeName(raw, flag) {
  if (flag & 0x0800) return raw.toString('utf8');
  // 未置位时按 cp437 处理；中文包绝大多数由 Windows 以 GBK 写入，做一次回退尝试
  const asUtf8 = raw.toString('utf8');
  if (!asUtf8.includes('\uFFFD')) return asUtf8;
  try { return new TextDecoder('gbk').decode(raw); } catch { return raw.toString('latin1'); }
}

/** 归一化路径：统一分隔符、去掉根目录前缀与 ./ */
const normPath = s => String(s).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

/* 解析/超限都是上传内容问题：直接抛出统一 400 类型，避免 read()/stream() 阶段的
   伪造声明值错误绕到通用 500 分支。调用方已有 badRequest 包装时行为保持不变。 */
const archiveError = (message, code = 'INVALID_ARCHIVE') => Object.assign(badRequest(message), { code });
const limitError = message => archiveError(message, 'ARCHIVE_LIMIT');

/**
 * 中央目录解析。readAt 只是底层区间读取；这里统一校验整数、包边界和实际返回长度，
 * 防止内存 subarray 截断、存储驱动短读或 FileHandle 按伪造长度分配。
 */
async function buildIndex(rawReadAt, size) {
  if (!Number.isSafeInteger(size) || size < 22) throw archiveError('压缩包为空或不是有效的 zip 文件');

  const readAt = async (off, len, label = '压缩包数据') => {
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || off + len > size) {
      throw archiveError(`${label}越界，文件可能不完整（请确认上传未被截断）`);
    }
    if (len === 0) return Buffer.alloc(0);
    const buf = await rawReadAt(off, len);
    if (!Buffer.isBuffer(buf) || buf.length !== len) {
      throw archiveError(`${label}不完整（需要 ${len} 字节，实际 ${buf?.length || 0} 字节），文件可能已截断`);
    }
    return buf;
  };

  const tailLen = Math.min(size, 22 + 65535);
  const tail = await readAt(size - tailLen, tailLen, '压缩包目录信息');
  const maxDirBytes = config.unzip.maxCentralDirMb * MB;
  const eocdShapeValid = i => {
    if (i < 0 || i + 22 > tail.length || tail.readUInt32LE(i) !== SIG_EOCD) return false;
    if (i + 22 + tail.readUInt16LE(i + 20) !== tail.length) return false;
    const disk = tail.readUInt16LE(i + 4), cdDisk = tail.readUInt16LE(i + 6);
    const diskEntries = tail.readUInt16LE(i + 8), count = tail.readUInt16LE(i + 10);
    const dirSize = tail.readUInt32LE(i + 12), dirOff = tail.readUInt32LE(i + 16);
    if (disk !== 0 || cdDisk !== 0 || diskEntries !== count) return false;
    if (count === 0xffff || dirSize === 0xffffffff || dirOff === 0xffffffff) return false;
    const end = size - tailLen + i;
    if (dirOff + dirSize > end || dirSize > maxDirBytes || count > config.unzip.maxEntries) return false;
    if (count === 0) return dirSize === 0 && dirOff === 0 && end === 0;
    return dirSize >= count * 46;
  };
  let at = -1, rawAt = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== SIG_EOCD || i + 22 + tail.readUInt16LE(i + 20) !== tail.length) continue;
    rawAt = i;                              // 保留最后一个“形状像 EOCD”的候选，供明确报错
    if (eocdShapeValid(i)) { at = i; break; }
  }
  /* 注释里允许出现 EOCD 签名：优先选结构完整的真 EOCD；全是伪造候选时则解析最后
     一个候选并给出目录越界/条目数/ZIP64 等明确原因，而不是笼统报“找不到”。 */
  if (at < 0) at = rawAt;
  if (at < 0) throw archiveError('未找到压缩包目录信息（EOCD），请确认上传的是 .zip 格式');

  const disk = tail.readUInt16LE(at + 4);
  const cdDisk = tail.readUInt16LE(at + 6);
  const diskEntries = tail.readUInt16LE(at + 8);
  const total = tail.readUInt16LE(at + 10);
  const cdSize = tail.readUInt32LE(at + 12);
  const cdOff = tail.readUInt32LE(at + 16);
  const eocdOff = size - tailLen + at;
  if (disk !== 0 || cdDisk !== 0 || diskEntries !== total) {
    throw archiveError('不支持跨盘 ZIP，或压缩包目录条目数不一致，请重新打包后再上传');
  }
  if (total === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    throw archiveError('暂不支持 ZIP64 压缩包，请改用普通 ZIP 或拆分后再上传');
  }
  const cdEnd = cdOff + cdSize;
  if (cdEnd > eocdOff) throw archiveError('压缩包目录信息越界，文件可能不完整（请确认上传未被截断）');
  if (total === 0) {
    if (cdSize !== 0 || cdOff !== 0 || eocdOff !== 0) throw archiveError('压缩包目录条目数与目录大小不一致，拒绝解析伪造的空目录');
  } else {
    if (cdSize < total * 46) throw archiveError('压缩包目录大小不足以容纳声明条目，文件可能已损坏');
    if (total > config.unzip.maxEntries) {
      throw limitError(`压缩包内条目过多（${total} 个，上限 ${config.unzip.maxEntries} 个），请拆分后再上传`);
    }
  }
  /* 独立于解压总量的目录上限：伪造超大 cdSize 不会触发巨额 Buffer 分配。
     配置只是第二道约束；默认 16MB 已远大于本系统 8000 条目的正常目录。 */
  if (cdSize > maxDirBytes) {
    throw limitError(`压缩包中央目录声明 ${(cdSize / MB).toFixed(0)}MB，超过 ${config.unzip.maxCentralDirMb}MB 上限，请拆分后再上传`);
  }

  const buf = await readAt(cdOff, cdSize, '压缩包中央目录');
  const out = [];
  let off = 0;
  for (let i = 0; i < total; i++) {
    if (off + 46 > buf.length) throw archiveError('压缩包中央目录被截断，文件可能不完整');
    if (buf.readUInt32LE(off) !== SIG_CENTRAL) throw archiveError('压缩包中央目录条目损坏，文件可能不完整');
    const method = buf.readUInt16LE(off + 10);
    const flag = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const recordLen = 46 + nameLen + extraLen + commentLen;
    if (off + recordLen > buf.length) throw archiveError('压缩包中央目录条目长度越界，文件可能已损坏');
    if (flag & 0x0001) throw archiveError('不支持加密 ZIP 条目，请去掉密码后重新压缩');
    if (method !== 0 && method !== 8) throw archiveError(`不支持的 ZIP 压缩方式(${method})，请重新打包后再上传`);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      throw archiveError('暂不支持 ZIP64 条目，请改用普通 ZIP 或拆分后再上传');
    }
    if (nameLen === 0) throw archiveError('压缩包内存在空文件名，请重新打包后再上传');
    const rawName = buf.subarray(off + 46, off + 46 + nameLen);
    off += recordLen;

    const path = normPath(decodeName(rawName, flag));
    if (!path) throw archiveError('压缩包内存在空文件名，请重新打包后再上传');
    const isDir = path.endsWith('/');
    out.push({
      path, isDir, method, flag,
      name: path.split('/').filter(Boolean).pop() || '',
      dir: path.split('/').slice(0, -1).join('/'),
      size: uncompSize, compSize, localOff, _dataStart: null,
    });
  }
  if (off !== buf.length) throw archiveError('压缩包目录条目数与实际目录大小不一致，文件可能已损坏');

  const files = out.filter(e => !e.isDir);
  const maxEntryBytes = config.unzip.maxEntryMb * MB;
  const maxTotalBytes = config.unzip.maxTotalMb * MB;
  const totalUncomp = files.reduce((a, e) => a + e.size, 0);
  const totalComp = files.reduce((a, e) => a + e.compSize, 0);
  const maxEntry = files.reduce((a, e) => Math.max(a, e.size), 0);
  const maxComp = files.reduce((a, e) => Math.max(a, e.compSize), 0);
  if (files.length > config.unzip.maxEntries) {
    throw limitError(`压缩包内文件过多（${files.length} 个，上限 ${config.unzip.maxEntries} 个），请拆分后再上传`);
  }
  if (maxEntry > maxEntryBytes) {
    throw limitError(`压缩包内有单个文件声明超过 ${config.unzip.maxEntryMb}MB（最大约 ${(maxEntry / MB).toFixed(0)}MB），请拆分后再上传`);
  }
  if (totalUncomp > maxTotalBytes) {
    throw limitError(`压缩包解压后约 ${(totalUncomp / MB).toFixed(0)}MB，超过 ${config.unzip.maxTotalMb}MB 上限，请拆分后再上传`);
  }
  /* 压缩输入也受限：避免极端低压缩比包按声明值读出巨量压缩字节。
     deflate 极小开销可由上传包体限制吸收，达到输出上限的边界包仍可能因压缩开销被拒。 */
  if (maxComp > Math.min(maxEntryBytes, maxTotalBytes) || totalComp > maxTotalBytes) {
    throw limitError(`压缩包内压缩数据超过单文件 ${config.unzip.maxEntryMb}MB 或总量 ${config.unzip.maxTotalMb}MB 上限，请拆分后再上传`);
  }
  if (files.some(e => e.method === 0 && e.compSize !== e.size)) {
    throw archiveError('ZIP 存储条目的压缩大小与解压大小不一致，文件可能已损坏');
  }

  /* 打开包时就核本地头与数据区间，不能等业务读某一条时才意外越界。
     cdOff 是本地数据区的硬边界；本地头后的 compSize 必须完整落在其中。 */
  for (const e of files) {
    if (e.localOff > cdOff - 30) throw archiveError(`条目本地头越界：${e.path}`);
    const lh = await readAt(e.localOff, 30, `条目本地头（${e.path}）`);
    if (lh.readUInt32LE(0) !== SIG_LOCAL) throw archiveError(`条目本地头损坏：${e.path}`);
    if (lh.readUInt16LE(8) !== e.method || (lh.readUInt16LE(6) & 0x0001)) {
      throw archiveError(`条目本地头与中央目录不一致：${e.path}`);
    }
    const start = e.localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    if (start > cdOff || e.compSize > cdOff - start) {
      throw archiveError(`条目压缩数据越界：${e.path}（请确认上传未被截断）`);
    }
    e._dataStart = start;
  }

  return { entries: out, files, size, readAt };
}

/** 统一对外结构：read() 一律返回 Promise，内存与磁盘两种方式调用点相同 */
function packApi(index) {
  const byPath = new Map(index.files.map(f => [f.path, f]));
  const dirs = [...new Set(index.entries.filter(e => e.isDir).map(e => e.path.replace(/\/$/, '')))];
  const maxEntryBytes = config.unzip.maxEntryMb * MB;
  const maxTotalBytes = config.unzip.maxTotalMb * MB;
  /* 声明值只做预检；每次 read/stream 的真实输出都逐块累计，伪造小 size 不能绕过总量闸。
     重复读取也计入实际处理量，避免并发重读同一条目放大资源消耗。 */
  let actualTotal = 0;
  const charge = (e, produced, outputBytes) => {
    if (produced > maxEntryBytes) {
      throw limitError(`压缩包条目实际输出超过 ${config.unzip.maxEntryMb}MB 单文件上限：${e.path}`);
    }
    actualTotal += outputBytes;
    if (actualTotal > maxTotalBytes) {
      throw limitError(`压缩包实际解压总量超过 ${config.unzip.maxTotalMb}MB 上限，请拆分后再上传`);
    }
  };

  async function* compressedChunks(e) {
    for (let pos = 0; pos < e.compSize; pos += IO_CHUNK_BYTES) {
      yield await index.readAt(e._dataStart + pos, Math.min(IO_CHUNK_BYTES, e.compSize - pos), `条目压缩数据（${e.path}）`);
    }
  }

  async function* decodedChunks(e) {
    let produced = 0;
    const src = Readable.from(compressedChunks(e), { objectMode: false });
    if (e.method === 0) {
      try {
        for await (const chunk of src) {
          produced += chunk.length;
          charge(e, produced, chunk.length);
          yield chunk;
        }
      } finally { src.destroy(); }
    } else {
      const inflater = zlib.createInflateRaw();
      src.on('error', err => inflater.destroy(err));
      inflater.on('error', () => src.destroy());
      src.pipe(inflater);
      try {
        for await (const chunk of inflater) {
          produced += chunk.length;
          charge(e, produced, chunk.length);
          yield chunk;
        }
      } catch (err) {
        if (err?.code === 'ARCHIVE_LIMIT') throw err;
        throw archiveError(`条目解压失败：${e.path}（${String(err?.message || err).slice(0, 120)}）`);
      } finally {
        src.destroy();
        inflater.destroy();
      }
    }
    if (produced !== e.size) {
      throw archiveError(`条目实际解压大小与目录声明不一致：${e.path}（声明 ${e.size} 字节，实际 ${produced} 字节）`);
    }
  }

  async function stream(path) {
    const e = byPath.get(path);
    if (!e) throw archiveError(`压缩包内没有该文件：${path}`);
    return Readable.from(decodedChunks(e), { objectMode: false });
  }

  return {
    entries: index.entries,
    files: index.files,
    dirs,
    size: index.size,
    async read(path) {
      const chunks = [];
      for await (const chunk of await stream(path)) chunks.push(chunk);
      return Buffer.concat(chunks);
    },
    /** 按路径返回受限输出流；store/deflate 均不会先整条读进内存。 */
    stream,
    filesIn(dir) {
      const d = normPath(dir).replace(/\/$/, '');
      return index.files.filter(f => (d === '' ? !f.dir.includes('/') : f.dir === d));
    },
    filesUnder(dir) {
      const d = normPath(dir).replace(/\/$/, '');
      return index.files.filter(f => f.dir === d || f.dir.startsWith(d + '/'));
    },
    topDirs() {
      return [...new Set(index.files.map(f => f.dir.split('/')[0]).filter(Boolean))];
    },
  };
}

/** 内存版（小包）。read()/stream() 为异步，与文件版一致 */
export async function readZip(buf) {
  if (!Buffer.isBuffer(buf)) throw archiveError('readZip 需要 Buffer');
  const index = await buildIndex(async (off, len) => buf.subarray(off, off + len), buf.length);
  return packApi(index);
}

/**
 * 对象存储版。字节按固定小区间向存储要，永不整包进内存。
 * @param {{getRange:(k:string,start:number,len:number)=>Promise<Buffer|null>, size:(k:string)=>Promise<number>}} storage
 */
export async function openStorageZip(storage, key) {
  const size = await storage.size(key);
  if (!size) throw archiveError('对象存储里没有这个压缩包（可能已被清理）');
  const readAt = async (off, len) => {
    const b = await storage.getRange(key, off, len);
    if (!b) throw archiveError(`读取压缩包区间失败：offset=${off} len=${len}`);
    return b;
  };
  const index = await buildIndex(readAt, size);
  return { ...packApi(index), key, size, close: async () => {} };
}

/** 文件版（大包）。目录有独立上限，条目按 64KB 块 pread，并发读互不影响。 */
export async function openFileZip(filePath) {
  const st = await fsp.stat(filePath);
  if (!st.isFile()) throw archiveError('不是文件，无法作为压缩包打开');
  const handle = await fsp.open(filePath, 'r');
  let closed = false;
  const readAt = async (off, len) => {
    if (closed) throw archiveError('压缩包已关闭');
    /* 所有调用先经 buildIndex 的边界校验；这里再守一次，确保未来新增读取点也不会按外部值分配。 */
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || off + len > st.size) {
      throw archiveError('压缩包读取区间越界，文件可能不完整');
    }
    const b = Buffer.allocUnsafe(len);
    let got = 0;
    while (got < b.length) {
      const r = await handle.read(b, got, b.length - got, off + got);
      if (r.bytesRead === 0) break;
      got += r.bytesRead;
    }
    return got === b.length ? b : b.subarray(0, got);
  };
  let index;
  try {
    index = await buildIndex(readAt, st.size);
  } catch (e) {
    closed = true;
    await handle.close().catch(() => {});
    throw e;
  }
  const api = packApi(index);
  const close = async () => { if (!closed) { closed = true; await handle.close().catch(() => {}); } };
  return { ...api, path: filePath, close };
}
