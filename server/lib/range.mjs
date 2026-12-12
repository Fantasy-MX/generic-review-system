import config from '../config.mjs';

/**
 * HTTP Range 解析（材料预览专用，够小够严即可）。
 *
 * 为什么必须支持 Range：浏览器内置 PDF 查看器是按字节区间取数的——不支持时它会把整份文件
 * 重新拉一遍甚至反复重试，10 多位专家同时长时间翻阅几十 MB 的主材料，服务端就得把整份 PDF
 * 读进内存若干次，1c1g 的实例会直接被压垮。支持 Range 后每次只搬运请求的那一段，
 * 内存占用与文件大小无关。
 *
 * 只支持单区间（`bytes=a-b` / `bytes=a-` / `bytes=-n`）。多区间（multipart/byteranges）
 * 浏览器 PDF 查看器不会用到，明确拒绝比半实现更安全。
 *
 * @returns {{kind:'full'} | {kind:'partial',start:number,end:number} | {kind:'invalid'} | {kind:'unsatisfiable'} | {kind:'too-wide',start:number,end:number}}
 */
export function parseRange(header, size) {
  const raw = String(header || '').trim();
  if (!raw) return { kind: 'full' };
  if (!/^bytes=/i.test(raw)) return { kind: 'invalid' };
  const spec = raw.slice(6).trim();
  if (spec.includes(',')) return { kind: 'invalid' };        // 多区间不做半实现：判无效 → 400 中文原因（与接口清单一致）

  const m = /^(\d*)-(\d*)$/.exec(spec);
  if (!m || (m[1] === '' && m[2] === '')) return { kind: 'invalid' };

  let start, end;
  if (m[1] === '') {                                          // bytes=-n → 末尾 n 字节
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) return { kind: 'invalid' };
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
    return { kind: 'unsatisfiable' };
  }
  if (end >= size) end = size - 1;

  /* 单次区间上限：防止有人把预览口当下载器整份搬运（材料只可看不可下载是硬要求）。
     超上限时钳到窗口首段返回 206，查看器会继续请求后续区间，翻阅体验不受影响。 */
  const max = config.http.rangeMaxBytes;
  if (end - start + 1 > max) return { kind: 'too-wide', start, end: start + max - 1 };
  return { kind: 'partial', start, end };
}

/** Content-Range 头值 */
export const contentRange = (start, end, size) => `bytes ${start}-${end}/${size}`;
