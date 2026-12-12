/**
 * 压缩包的**统一入口**（开源版：只支持 ZIP）。
 *
 * 设计要点：
 *   · 按**文件头**判断格式，不看后缀——把 zip 改名成别的、或者拿别的类型改名成 .zip，
 *     都按真实内容处理（错的是名字不是内容）。
 *   · 所有调用点（预览 / 提交 / 分片合并后的导入作业）都走这里，导入业务不需要关心实现。
 *   · zip 走 `lib/unzip.mjs` 的流式区间读：不落地、不整包进内存，压缩炸弹在中央目录上就被拦住。
 *
 * 关于 RAR：上游版本曾内置一个 WASM 解压器（`node-unrar-js`）支持 .rar 材料包，
 * 其 WASM 由 RARLAB 的 UnRAR 源码编译而来，许可与 MIT 不同，分发存在法律不确定性，
 * 因此在开源版本中**整条 RAR 解压链路已移除**：仍保留文件头识别，但只用于给出明确的中文提示。
 * 若你所在机构的法务确认可以分发该组件，按以下三步即可恢复：
 *   1. `npm i node-unrar-js`，从历史版本取回 `server/lib/rar-extract-child.mjs`；
 *   2. 恢复本文件里 `openRar` / `dirPackage` / `extractRar` 三个函数；
 *   3. 在 `readPackageFromBuffer` / `openPackageFromFile` / `openPackageFromStorage` 里
 *      把 `isRarBuffer` 分支接回 `openRar` 系列函数。
 * 注意：材料**附件**上传不受影响，.rar 仍可作为单个佐证材料文件上传保存（不涉及解压）。
 */
import fs from 'node:fs';
import { readZip, openFileZip, openStorageZip } from './unzip.mjs';

const RAR4 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]);         // "Rar!\x1A\x07\x00"
const RAR5 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);   // "Rar!\x1A\x07\x01\x00"

/** zip：PK\x03\x04 / PK\x05\x06（空包）/ PK\x07\x08（跨盘标记） */
export const isZipBuffer = b => !!b && b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b
  && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07);

/** RAR4 / RAR5 的文件头魔数（开源版不解析，只用于给出明确提示） */
export const isRarBuffer = b => !!b && ((b.length >= 7 && b.subarray(0, 7).equals(RAR4))
  || (b.length >= 8 && b.subarray(0, 8).equals(RAR5)));

/** 可作为材料包导入的内容：开源版只有 zip */
export const isPackageBuffer = b => isZipBuffer(b);

/**
 * 文件头认不出来时的中文原因（三个入口共用一句，别各自写一遍）。
 * SFX 自解压包单独说：它的头是 `MZ`（PE 可执行文件），后缀多半写着 .zip，
 * 只回一句"不是 zip"，管理员会以为是包坏了，实际是打包时选了"自解压格式"。
 */
const notArchive = head => {
  if (head && head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) {
    return '这是自解压程序（SFX，WinRAR 的"压缩为 EXE"），系统只收普通 zip 包：请重新压缩并选 ZIP 格式';
  }
  return '不是 zip 压缩包（本系统仅支持 .zip 材料包）';
};

/** RAR 包：明确说清"能收什么、该怎么办"，而不是让管理员猜 */
const rarUnsupported = () => new Error(
  '这是 RAR 压缩包：开源版本仅支持 ZIP 材料包。请用打包工具把材料重新压缩为 .zip 后上传（右键 → 压缩为 ZIP，或 `zip -r 材料包.zip 目录/`）');

/** 预览路径：整包在内存里（小包） */
export async function readPackageFromBuffer(buf) {
  if (isRarBuffer(buf)) throw rarUnsupported();
  if (isZipBuffer(buf)) return readZip(buf);
  throw new Error(notArchive(buf));
}

/** 提交路径：先读文件头判格式，zip 维持流式区间读 */
export async function openPackageFromFile(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  let head;
  try {
    const b = Buffer.alloc(8);
    const { bytesRead } = await fh.read(b, 0, 8, 0);
    head = b.subarray(0, bytesRead);
  } finally { await fh.close(); }
  if (isRarBuffer(head)) throw rarUnsupported();
  if (isZipBuffer(head)) return openFileZip(filePath);
  throw new Error(notArchive(head));
}

/** 分片合并后的包在对象存储里：先取头 8 字节判格式 */
export async function openPackageFromStorage(storage, key) {
  const head = await storage.getRange(key, 0, 8);
  if (!head || !head.length) throw new Error('对象存储里没有这个压缩包（可能已被清理），请重新上传材料包');
  if (isRarBuffer(head)) throw rarUnsupported();
  if (isZipBuffer(head)) return openStorageZip(storage, key);
  throw new Error(notArchive(head));
}
