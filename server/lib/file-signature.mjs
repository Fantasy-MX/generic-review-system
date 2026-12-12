/**
 * 上传文件的**内容签名**校验（等保二级 8.1.4.4 入侵防范 / 8.1.4.5 恶意代码防范的应用侧落点）。
 *
 * 为什么光有扩展名白名单不够：`UPLOAD_EXTS` 与届次参数 `material_allowed_ext` 挡的是
 * "文件名后缀不在名单里"，但后缀是客户端自己写的——把一个脚本、一个 html、
 * 一个任意二进制改名成 `申报书.pdf` 就能进库。进了库之后它会被材料流接口按
 * `.pdf` 的白名单 MIME 送回浏览器，虽然现代浏览器不会把它当网页执行，
 * 但"库里存着什么内容其实没人知道"这件事本身就是评审材料的完整性风险：
 * 一份根本不是主材料的文件挂上了版本号，评委打开看到的是坏文件，而留痕写着"上传成功"。
 *
 * 所以这里只认**文件头的前若干字节**（magic number），规则按扩展名分族：
 * 同一族内的不同写法一律放行（例如 Word 允许"存成 .doc 后缀的 OOXML 包"，
 * 这是 Word 自己的合法行为，拦它等于拦真实用户的正常文件）。
 * 判定不认大小写、不认后缀以外的任何东西，也不去解析文件内容（不引入 PDF 解析库）。
 */

const SIG = {
  pdf: b => head(b, 1024).includes('%PDF-'),                       // 规范允许头部前有少量字节
  jpg: b => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF,       // JPEG SOI
  jpeg: null,                                                       // 同 jpg（下面补）
  png: b => b[0] === 0x89 && b.subarray(1, 4).toString('latin1') === 'PNG',
  gif: b => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1')),
  webp: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
  bmp: b => b.subarray(0, 2).toString('latin1') === 'BM',
  /* 现代 Office（docx/xlsx/pptx）与 zip 同为 PKZIP 容器 */
  zip: b => b.subarray(0, 4).toString('latin1') === 'PK\x03\x04'
    || b.subarray(0, 4).toString('latin1') === 'PK\x05\x06'        // 空包（End of CD）
    || b.subarray(0, 4).toString('latin1') === 'PK\x07\x08',       // 分卷
  docx: null, xlsx: null, pptx: null,                              // 同 zip（下面补）
  /* 老式 OLE 复合文档：doc/xls/ppt/wps 的常见形态。三种写法一律放行——
     OLE、"存成 .doc 的 OOXML 包"（Word 自己的合法行为）、以及另存成 RTF 却保留办公后缀的
     （办公室里极常见）。要拦的是"根本不是办公文档的伪装件"，不是同事的正常文件。 */
  doc: b => b.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
    || SIG_IS_ZIP(b) || head(b, 5).startsWith('%RTF'),
  xls: null, ppt: null, wps: null,                                  // 同上（下面补）
  /* RAR4/RAR5 共用前 6 字节（Rar! + 0x1A + 0x07），后面才是版本字节。
     这里以前写成取 7 字节比 6 字节的字面量，永远不相等——等于把真实 .rar 全拦了。 */
  rar: b => b.subarray(0, 6).toString('latin1') === 'Rar!\x1a\x07',
  txt: b => !b.includes(0),                                        // 纯文本里不该出现 NUL 字节
};
const SIG_IS_ZIP = b => b.subarray(0, 2).toString('latin1') === 'PK';

/* 一族之内共用一条判据：显式写出来比"看着像漏了"好读 */
SIG.jpeg = SIG.jpg;
SIG.xlsx = SIG.zip; SIG.pptx = SIG.zip; SIG.docx = SIG.zip;
SIG.xls = SIG.doc; SIG.ppt = SIG.doc; SIG.wps = SIG.doc;

const head = (buf, n) => buf.subarray(0, Math.min(buf.length, n)).toString('latin1');

/** 已登记规则的后缀清单——自检脚本按这份清单逐个配"真文件头"正样本，
 *  新增一条规则而不给正样本，测试就会红（拦错后缀这种事只靠肉眼看不出来） */
export function signatureExts() {
  return Object.keys(SIG);
}

/**
 * @returns {string|null} 中文原因；null＝放行
 * buffer 只取头部即可，不需要整份进内存（调用点手上本来就有整份）
 */
export function signatureProblem(ext, buffer) {
  const key = String(ext || '').toLowerCase();
  const rule = SIG[key];
  if (!rule) return null;                                  // 未知后缀：不在本模块的职责内
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (!buf.length) return `.${key} 文件内容为空，无法确认它是一份${labelOf(key)}`;
  let ok = false;
  try { ok = rule(buf); } catch { ok = false; }
  return ok ? null : `文件内容与后缀 .${key} 不一致（看起来不是${labelOf(key)}），已拒绝；请上传真实的生产文件`;
}

const LABELS = {
  pdf: 'PDF 文档', jpg: '图片', jpeg: '图片', png: '图片', gif: '图片', webp: '图片', bmp: '图片',
  zip: '压缩包', rar: '压缩包', doc: 'Word/Office 文档', docx: 'Word/Office 文档',
  xls: 'Word/Office 文档', xlsx: 'Word/Office 文档', ppt: 'Word/Office 文档', pptx: 'Word/Office 文档',
  wps: 'Word/Office 文档', txt: '纯文本文件',
};
const labelOf = ext => LABELS[ext] || `.${ext} 文件`;
