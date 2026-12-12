import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import config from '../config.mjs';

/**
 * 内置 gzip（不引第三方依赖）。分两块：
 *
 * 1) 静态资源：CSS/JS/HTML/SVG 这类文本文件首次请求时压一次并缓存，之后直接发预压好的字节。
 *    专家长时间驻留会反复加载同一批资源，压完体积大约降到 1/4，弱网下首屏差别很明显。
 * 2) 动态 JSON：只压 res.json 出来的响应体，超过阈值且客户端接受 gzip 才压。
 *    材料流（PDF）、xlsx/zip 导出**不经过这里**——它们本来就要按区间/原样字节发，压缩既没收益又会破坏 Range。
 */

const TEXT_EXT = new Set(['.css', '.js', '.mjs', '.html', '.svg', '.json', '.txt', '.map']);
const MIN_JSON_BYTES = 1024;

const cache = new Map();                       // absPath -> { gzip, size, mtimeMs, etag }
let cachedBytes = 0;
const CACHE_BYTES_MAX = 32 * 1024 * 1024;      // 预压缓存总量上限：超了就丢最旧的，避免无界增长

function fingerprint(p, st) {
  return `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
}

export function staticGzip(webDir) {
  return (req, res, next) => {
    if (!config.http.compressStatic || req.method !== 'GET' && req.method !== 'HEAD') return next();
    const accept = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(accept)) return next();
    const rel = decodeURIComponent(req.path);
    if (!TEXT_EXT.has(path.extname(rel).toLowerCase())) return next();

    const abs = path.join(webDir, rel === '/' ? 'index.html' : rel);
    if (!abs.startsWith(path.resolve(webDir))) return next();     // 路径穿越直接交给后续中间件处理
    let st = null;
    try { st = fs.statSync(abs); } catch { return next(); }       // 文件不存在：走原有兜底逻辑
    if (!st.isFile()) return next();

    const etag = fingerprint(abs, st);
    if (req.headers['if-none-match'] === etag) { res.status(304).end(); return; }

    let hit = cache.get(abs);
    if (hit && hit.etag === etag) {
      /* 命中预压缓存 */
    } else {
      if (hit) { cachedBytes -= hit.gzip.length; cache.delete(abs); }
      const raw = fs.readFileSync(abs);
      const gzip = zlib.gzipSync(raw, { level: 6 });
      hit = { gzip, size: raw.length, mtimeMs: st.mtimeMs, etag };
      cache.set(abs, hit);
      cachedBytes += gzip.length;
      while (cachedBytes > CACHE_BYTES_MAX && cache.size > 1) {
        const [oldest] = cache.keys();
        cachedBytes -= cache.get(oldest).gzip.length;
        cache.delete(oldest);
      }
    }
    res.setHeader('Content-Type', contentTypeOf(rel));
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', etag);
    /* 文本资源用"必须回源校验"而不是 immutable：本项目资源文件名不带 hash，
       发布后同名替换是常态，缓存一年会让用户跑在旧代码上。 */
    res.setHeader('Cache-Control', config.env === 'local' ? 'no-cache' : 'public, max-age=0, must-revalidate');
    res.setHeader('Content-Length', hit.gzip.length);
    if (req.method === 'HEAD') return res.end();
    return res.end(hit.gzip);
  };
}

const TYPES = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json; charset=utf-8',
};
const contentTypeOf = p => TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream';

/** 动态 JSON 响应压缩：挂在 express 初始化处，包住 res.json */
export function jsonGzip() {
  return (req, res, next) => {
    const orig = res.json.bind(res);
    res.json = body => {
      const accept = String(req.headers['accept-encoding'] || '');
      if (!config.http.compressStatic || !/\bgzip\b/i.test(accept)) return orig(body);
      try {
        const text = JSON.stringify(body);
        if (Buffer.byteLength(text) < MIN_JSON_BYTES) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          return res.send(text);
        }
        /* 异步压缩：原先是 zlib.gzipSync。评分汇总的实时表、任务列表这类响应到几百 KB 后，
           一次同步压缩要占住事件循环十几到几十毫秒，而本进程只有一个循环、node:sqlite 又是同步的
           ——管理员每刷新一次看板，正在提交分数的专家就被顺带卡一下。
           改成 zlib.gzip 回调版：响应字节完全相同，只是写出晚一个 tick，客户端无感。 */
        zlib.gzip(Buffer.from(text, 'utf8'), { level: 5 }, (err, gzip) => {
          if (err || !gzip) return orig(body);                        // 压缩失败退回未压缩原路径，绝不把接口打挂
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.setHeader('Content-Length', gzip.length);
          res.end(gzip);
        });
        return res;
      } catch (e) { return orig(body); }            // 压缩链路任何异常都退回原路径，绝不能因为优化把接口打挂
    };
    next();
  };
}

/** 测试与运维观测用 */
export function gzipStats() {
  return { entries: cache.size, bytes: cachedBytes, enabled: config.http.compressStatic };
}
