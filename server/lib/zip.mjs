import { Readable } from 'node:stream';

/**
 * 极简 ZIP 写入器（store 方式，不压缩）。零依赖，用于"材料打包供线下使用"。
 * PDF/Word 本身已压缩，store 模式体积几乎不变且写入快；后续如需压缩可换 zip-lib。
 */
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosTime(d = new Date()) {
  return { time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF,
    date: (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF };
}

export function zip(entries) {
  const chunks = [], central = [];
  let offset = 0;
  const { time, date } = dosTime();
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name.replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);           // UTF-8 文件名标志
    local.writeUInt16LE(0, 8);                 // store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));

    offset += local.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, end]);
}

/** 流式 ZIP（store + data descriptor）：源可以是 Buffer 或 Readable/async iterable，内存不随材料总量增长。 */
export async function* zipStream(entries) {
  const central = [];
  let offset = 0, count = 0;
  const { time, date } = dosTime();
  for (const e of entries) {
    const nameBuf = Buffer.from(String(e.name || 'file').replace(/\\/g, '/'), 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6);           // UTF-8 + data descriptor
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12);
    local.writeUInt32LE(0, 14); local.writeUInt32LE(0, 18); local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    yield local; yield nameBuf;
    let crc = 0xFFFFFFFF, size = 0;
    const source = Buffer.isBuffer(e.data) || typeof e.data === 'string'
      ? [Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8')]
      : (e.data?.[Symbol.asyncIterator] ? e.data : Readable.from(e.data || []));
    for await (let chunk of source) {
      if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
      for (const b of chunk) crc = crcTable[(crc ^ b) & 0xFF] ^ (crc >>> 8);
      size += chunk.length;
      if (size > 0xFFFFFFFF) throw new Error('ZIP 单条目超过 4GB，请拆分后打包');
      yield chunk;
    }
    crc = (crc ^ 0xFFFFFFFF) >>> 0;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(size, 8); descriptor.writeUInt32LE(size, 12);
    yield descriptor;
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0808, 8); cd.writeUInt16LE(0, 10); cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(size, 20); cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += local.length + nameBuf.length + size + descriptor.length;
    count++;
  }
  if (count > 0xFFFF) throw new Error('ZIP 条目超过 65535，请拆分后打包');
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  yield cdBuf; yield end;
}

export const safeZipName = s => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120);
