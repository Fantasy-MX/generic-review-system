/**
 * PDF 页面裁剪框归一（零依赖、纯字节操作）。
 *
 * 部分导出工具会把封面页写成：
 *   << /CropBox [0 0 0 0] /MediaBox [ 0 0 595 842 ] ... /Type /Page >>
 * 无效面积的 CropBox 在 Chromium/PDFium 里会按 0×0 渲染。这里把页面字典里的无效
 * CropBox 等长替换为空格，使阅读器回退 MediaBox；有效裁剪框与间接引用不动。
 *
 * 三条硬约束，每一条都有事故或交叉审查的来历：
 *  1) **性能**：本函数在每份上传 PDF 的同步路径上。2026-11-27 审查 H-01 实测过一个平方级写法
 *     （每个命中点向前 lastIndexOf 找对象头）：20,000 个 token 要 1 秒，文件再大就是几十秒，
 *     主线程烧满、全站请求无响应。所以这里只做三遍**单向**扫描：stream 区间一遍、对象头一遍、
 *     /CropBox 命中一遍；所有游标只前进不回退，每个命中点只做常数级判断 + 一次二分。
 *  2) **不误改流数据**：H-02 实测"流里写一个伪对象头 `1 0 obj << /Type /Page /CropBox [0 0 0 0] >>`"
 *     就能骗过"最近 obj + 正则"的判据、把内容流改坏。所以先建 stream/endstream 区间表，
 *     命中点落在区间内一律不动——宁可漏修（页还能看），绝不误改（文件废掉）。
 *  3) **判无效面积而不是只认四个零**：M-01 指出 `[0 0 0 842]`（零宽）、`[0 0 595 0]`（零高）
 *     同样渲染不出页面。按 (x2-x1)*(y2-y1) <= 0 判定，负宽负高一并覆盖。
 *
 * 局限（有意为之）：压进 /ObjStm 的页面字典看不到；间接引用（`/CropBox 9 0 R`）不动。
 */
const KEY = Buffer.from('/CropBox', 'latin1');
const OBJ = Buffer.from('obj', 'latin1');
const STREAM = Buffer.from('stream', 'latin1');
const LENGTH_KEY = Buffer.from('/Length', 'latin1');
const ENDSTREAM = Buffer.from('endstream', 'latin1');
const PAGE_TYPE = /\/Type\s*\/Page(?![s])/;
const isWs = b => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c;
/* 校验「数字 空白 数字 空白 obj」时最多回看这么多字节 */
const HEAD_LOOKBACK = 24;
/* 命中点与其对象头之间的距离上限：页面字典不会有这么大，顺便挡住大段字符串拷贝 */
const MAX_SPAN = 16384;

/** 该位置是不是 "endobj" 尾部的那个 obj */
const isEndObjTail = (buf, i) => i >= 3 && buf[i - 1] === 0x64 && buf[i - 2] === 0x6e && buf[i - 3] === 0x65;
/** 该位置是不是 "endstream" 尾部的那个 stream：它前三个字节是 "end"(0x65,0x6e,0x64)。
 *  这里写错过一次（按 "eam" 判），结果 endstream 内部的 stream 被当成新流开头，
 *  后半份文档整段被划进流区间，该修的页面全被跳过。 */
const isEndStreamTail = (buf, i) => i >= 3 && buf[i - 1] === 0x64 && buf[i - 2] === 0x6e && buf[i - 3] === 0x65;

/** CropBox 是否**零面积**（宽为 0 或高为 0，含四个全零）。
 *
 *  只判"为零"，不判方向：PDF 里 `[0 841.89 595.276 0]` 这类 y 轴倒序的框完全合法
 *  （阅读器取 min/max 归一，渲染正常），云端 139 份材料里就有 6 页是这种写法。
 *  早先按"x2<=x1 || y2<=y1"判，会把这 6 页当成坏页去抹掉——那是把好文件改坏。
 *  交叉审查 M-01 的建议在这里修正为：宽 = |x2-x1|、高 = |y2-y1|，只有等于 0 才修。 */
function invalidRect(inner) {
  const v = inner.trim().split(/\s+/);
  if (v.length !== 4) return false;
  const n = v.map(Number);
  if (!n.every(Number.isFinite)) return false;
  return Math.abs(n[2] - n[0]) === 0 || Math.abs(n[3] - n[1]) === 0;
}

/**
 * 就地修补 buffer 里面积无效的 CropBox。
 * @param {Buffer} buf PDF 字节
 * @returns {{buffer: Buffer, fixed: number}} 同一个 buffer（已就地修改）与修补的页数
 */
export function fixZeroAreaCropBox(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < KEY.length + 4) return { buffer: buf, fixed: 0 };

  /* 第一遍：stream … endstream 之间的疑似流数据区间。只用于**排除**——判错方向也只是漏修（页还能看），
     绝不能反着判（会改坏文件）。区间终点按可靠度从高到低取：
       ① 对象字典里直接写的 `/Length N`：最可靠，直接算；
       ② 找不到就直接找 `endstream`，但**要求它后面紧跟 `endobj`**（真实流尾的标准形态）；
       ③ 两者都不成立（例如流内先出现一个假的 `endstream` 子串，复审 H-02R 的用例）——
          认不出来就不猜，区间**扩大到文件尾**。代价是后面的对象这轮不修，换来的是绝不误改。 */
  const ranges = [];
  for (let p = 0; ;) {
    const s = buf.indexOf(STREAM, p);
    if (s < 0) break;
    if (isEndStreamTail(buf, s)) { p = s + STREAM.length; continue; }
    const dataAt = s + STREAM.length;
    let end = -1;
    let skipTo = -1;                       // 若靠 endstream 定的尾，推进位置要跨过整个关键字
    /* ① 直接 /Length：只在 stream 关键字前 2KB 内找（字典不会离得更远） */
    const lk = buf.lastIndexOf(LENGTH_KEY, s);
    if (lk >= 0 && s - lk < 2048) {
      const m = /^\/Length\s+(\d+)/.exec(buf.subarray(lk, Math.min(buf.length, lk + 40)).toString('latin1'));
      if (m) {
        const cand = dataAt + Number(m[1]);
        if (cand > dataAt && cand <= buf.length) end = cand;
      }
    }
    /* ② / ③ 找 endstream，并检查它后面是不是真的 endobj */
    if (end < 0) {
      let q = dataAt, tries = 0;
      for (;;) {
        const e = buf.indexOf(ENDSTREAM, q);
        if (e < 0) { end = buf.length; break; }
        const tail = buf.subarray(e + ENDSTREAM.length, Math.min(buf.length, e + ENDSTREAM.length + 24)).toString('latin1');
        if (/endobj/.test(tail)) { end = e; skipTo = e + ENDSTREAM.length; break; }
        if (++tries >= 8) { end = buf.length; break; }   // 认不出真实流尾：保守扩到文件尾
        q = e + ENDSTREAM.length;
      }
    }
    ranges.push([dataAt, end]);
    /* 推进位置必须跨过整个 endstream 关键字：否则下一个 indexOf('stream') 会命中
       "endstream" 内部的那个 stream，凭空造出第二段区间。 */
    p = end >= buf.length ? buf.length : Math.max(skipTo > 0 ? skipTo : end, dataAt + 1);
    if (p >= buf.length) break;
  }
  /* 命中点按位置单调递增，区间指针也只前进，不做逐点线性查找 */
  let ri = 0;
  const inStream = at => {
    while (ri < ranges.length && ranges[ri][1] <= at) ri += 1;
    return ri < ranges.length && at >= ranges[ri][0];
  };

  /* 第二遍：真实对象头位置（「数字 空白 数字 空白 obj」，排除 endobj 尾巴）。数量与对象数同阶。 */
  const heads = [];
  for (let q = 0; ;) {
    const i = buf.indexOf(OBJ, q);
    if (i < 0) break;
    q = i + OBJ.length;
    if (isEndObjTail(buf, i)) continue;
    const head = buf.subarray(Math.max(0, i - HEAD_LOOKBACK), i).toString('latin1');
    if (!/\d+\s+\d+\s*$/.test(head)) continue;
    heads.push(i + OBJ.length);
  }
  /* 命中点所在字典的起点：heads 有序，二分定位（每命中一次 O(log n)） */
  const dictStartOf = at => {
    let lo = 0, hi = heads.length - 1, best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (heads[mid] <= at) { best = heads[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return best;
  };

  /* 第三遍：/CropBox 命中。from 只前进；命中点做常数级判断。 */
  let fixed = 0;
  for (let from = 0; ;) {
    const i = buf.indexOf(KEY, from);
    if (i < 0) break;
    let j = i + KEY.length;
    while (j < buf.length && isWs(buf[j])) j += 1;
    /* 不是 `/CropBox [ ... ]` 的数组写法（例如间接引用 `/CropBox 9 0 R`）：不动 */
    if (buf[j] !== 0x5b) { from = i + KEY.length; continue; }
    const close = buf.indexOf(0x5d, j + 1);
    if (close < 0) break;
    from = close + 1;
    if (!invalidRect(buf.subarray(j + 1, close).toString('latin1'))) continue;
    if (inStream(i)) continue;                       // 流数据里的同名字样：一律不动
    const dictAt = dictStartOf(i);
    if (dictAt < 0) continue;                        // 前面没有真实对象头，不猜
    if (i - dictAt > MAX_SPAN) continue;
    /* 中间出现 endobj / stream，说明命中点已不在该对象的字典区 */
    if (/endobj|stream/.test(buf.subarray(dictAt, i).toString('latin1'))) continue;
    /* 页面字典需带 /Type /Page（±800 字节窗口，沿用既有口径） */
    const near = buf.subarray(Math.max(0, i - 800), Math.min(buf.length, close + 800)).toString('latin1');
    if (!PAGE_TYPE.test(near)) continue;
    for (let k = i; k <= close; k += 1) buf[k] = 0x20;
    fixed += 1;
  }
  return { buffer: buf, fixed };
}
