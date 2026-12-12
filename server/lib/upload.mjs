/**
 * 上传文件名还原。
 *
 * busboy（multer 底层）按字节解码 Content-Disposition 里的 filename，
 * 而浏览器发的是 UTF-8 原始字节，于是「申报书.pdf」到服务端就成了「ç³æ¥ä¹¦.pdf」这类乱码。
 * 这个字符串会直接进 material_version.file_name、审计标签与界面提示——中文名一旦入库就永久是脏数据。
 *
 * 还原判据要保守：只有"整串都落在 U+0000~U+00FF 且含非 ASCII"才按 latin1→UTF-8 回转。
 * 真正的中文（U+4E00 起）不在该区间，不会被误转；RFC5987 的 filename* 已正确解码时同样不受影响。
 */

export function decodeUploadName(name) {
  const s = String(name ?? '');
  if (!s || !/[^\x20-\x7e]/.test(s)) return s;                  // 纯 ASCII：本来就是对的
  if (!/^[\x20-\xff]+$/.test(s)) return s;                      // 含 CJK 等高位字符：说明已正确解码
  try {
    const back = Buffer.from(s, 'latin1').toString('utf8');
    if (back && !back.includes('\uFFFD') && back !== s) return back;
  } catch { /* 还原失败就保持原样，绝不因此丢掉上传 */ }
  return s;
}

/**
 * 就地包装 multer 实例的 single()：所有既有 `upload.single('file')` 调用点无需改动。
 *
 * 第二参 limits 顺手解决一件 multer 本身没做的事：**multer 2.x 抛出的 LIMIT_FILE_SIZE
 * 不带 `err.limit`**（实测只有 code / field / message，见 scripts/check-perf-scale.mjs C 段）。
 * 而 413 的提示必须报"真的把这次请求挡下的那个上限"——系统里有三条不同的闸
 * （两张批量导入表 20MB、压缩包一次请求 50MB、单个文件 300MB），
 * 报错了数字管理员就会照着错误的建议去操作。所以由配置上限的那一方把它贴在错误上。
 */
export function patchMulterNames(mu, limits) {
  const declared = Number(limits?.fileSize) > 0 ? Number(limits.fileSize) : 0;
  const original = mu.single.bind(mu);
  mu.single = field => {
    const mw = original(field);
    return (req, res, next) => mw(req, res, err => {
      if (req.file) req.file.originalname = decodeUploadName(req.file.originalname);
      if (Array.isArray(req.files)) for (const f of req.files) f.originalname = decodeUploadName(f.originalname);
      if (err && err.code === 'LIMIT_FILE_SIZE' && !(Number(err.limit) > 0) && declared) err.limit = declared;
      next(err);
    });
  };
  return mu;
}
