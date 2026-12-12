import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { zip } from '../server/lib/zip.mjs';

process.env.NODE_ENV = 'local';
process.env.ALLOW_UNSAFE_NODE = '1';
const { readZip, openFileZip, openStorageZip } = await import('../server/lib/unzip.mjs');

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? (pass++, console.log('  ✔ ' + n + (x ? ' ' + x : ''))) : (fail++, console.log('  ✗ ' + n + ' ' + x)); };

/* 1) store 回环：含中文目录与文件名 */
const buf = zip([
  { name: '成果信息汇总表.xlsx', data: Buffer.from('sheet-bytes', 'utf8') },
  { name: '电子工程学院-张三-申报书/电子工程学院-张三-申报书.pdf', data: Buffer.from('%PDF-1.4 app', 'latin1') },
  { name: '电子工程学院-张三-申报书/电子工程学院-张三-附件.pdf', data: Buffer.from('%PDF-1.4 annex', 'latin1') },
  { name: '计算机学院-李四-申报书/说明.txt', data: Buffer.from('hi', 'utf8') },
]);
const z = await readZip(buf);
ok('store 包可解析', z.files.length === 4, `${z.files.length} 个文件`);
ok('顶层目录识别', z.topDirs().length === 2, z.topDirs().join(' | '));
ok('中文路径还原', z.files.some(f => f.name === '电子工程学院-张三-申报书.pdf'));
ok('按目录取直接子文件', z.filesIn('电子工程学院-张三-申报书').length === 2);
ok('递归取子目录文件', z.filesUnder('电子工程学院-张三-申报书').length === 2);
ok('字节内容一致', (await z.read('成果信息汇总表.xlsx')).toString('utf8') === 'sheet-bytes');
ok('缺失文件报错而不是返回 null', await z.read('不存在.pdf').then(() => false, e => /没有该文件/.test(e.message)));

/* 2) deflate 包：手工构造一个压缩条目（store 版 zip() 不带压缩，这里必须自己拼） */
const payload = Buffer.from('x'.repeat(5000), 'utf8');
const comp = zlib.deflateRawSync(payload);
const name = Buffer.from('甲-乙-申报书/大文件.pdf', 'utf8');
const lh = Buffer.alloc(30);
lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
lh.writeUInt16LE(8, 8); lh.writeUInt32LE(0, 14); lh.writeUInt32LE(comp.length, 18);
lh.writeUInt32LE(payload.length, 22); lh.writeUInt16LE(name.length, 26);
const cd = Buffer.alloc(46);
cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(0, 16);
cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(payload.length, 24);
cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
const localLen = lh.length + name.length + comp.length;
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
eocd.writeUInt32LE(cd.length + name.length, 12); eocd.writeUInt32LE(localLen, 16);
const deflated = Buffer.concat([lh, name, comp, cd, name, eocd]);
const z2 = await readZip(deflated);
ok('deflate 包可解析', z2.files.length === 1);
ok('deflate 解压正确', (await z2.read('甲-乙-申报书/大文件.pdf')).length === 5000);

/* 3) 文件版（大包路径）：与内存版逐字节一致，stream() 也能正确解压 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'unzip-test-'));
const bigBody = Buffer.alloc(6 * 1024 * 1024, 7);
for (let i = 0; i < bigBody.length; i += 997) bigBody[i] = (i / 997) % 251;
const bigZipBuf = zip([
  { name: 'A 学院-张三/A-申报书.pdf', data: bigBody },
  { name: 'B 学院-李四/B-附件.pdf', data: Buffer.from('%PDF-1.4 tiny', 'latin1') },
]);
const bigPath = path.join(TMP, 'big.zip');
fs.writeFileSync(bigPath, bigZipBuf);

const zf = await openFileZip(bigPath);
ok('文件版可解析（条目数与大小一致）', zf.files.length === 2 && zf.size === bigZipBuf.length, `files=${zf.files.length}`);
const viaFile = await zf.read('A 学院-张三/A-申报书.pdf');
ok('文件版读出的字节与内存版一致', viaFile.equals(bigBody), `${viaFile.length}B`);
ok('文件版目录聚合一致', zf.topDirs().length === 2 && zf.filesIn('B 学院-李四').length === 1);

const out = path.join(TMP, 'out.pdf');
await pipeline(await zf.stream('A 学院-张三/A-申报书.pdf'), fs.createWriteStream(out));
ok('stream() 可直接灌入可写流（流式落盘不等整条进内存）', fs.statSync(out).size === bigBody.length);
await zf.close();
let afterClose = false;
try { await zf.read('A 学院-张三/A-申报书.pdf'); } catch { afterClose = true; }
ok('close() 后再读会被拒（句柄不悬着）', afterClose);

/* 4) 截断与非法输入：给中文可读原因 */
const trunc = path.join(TMP, 'trunc.zip');
fs.writeFileSync(trunc, bigZipBuf.subarray(0, Math.floor(bigZipBuf.length / 2)));
try { await openFileZip(trunc); ok('被截断的包报错', false); }
catch (e) { ok('被截断的包报错（中文原因）', /EOCD|目录|不完整/.test(e.message), e.message.slice(0, 40)); }

try { await readZip(Buffer.from('not a zip at all, but long enough to pass the length gate')); ok('非法包报错', false); }
catch (e) { ok('非法包报错', /zip|EOCD/.test(e.message), e.message.slice(0, 30)); }

/* 5) 存储层区间读取：openStorageZip 与预览 Range 都依赖它，必须逐字节精确 */
{
  /* 把存储目录改到本测试的临时区内：绝不允许往开发用的 storage/ 里写测试文件 */
  const cfg = (await import('../server/config.mjs')).default;
  cfg.storage.dir = path.join(TMP, 'storage');
  const { getStorage } = await import('../server/lib/storage.mjs');
  const storage = await getStorage();
  const key = 'unzip-test/range.bin';
  const data = Buffer.alloc(3 * 1024 * 1024, 0);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  await storage.put(key, data);
  ok('size() 与写入字节一致', (await storage.size(key)) === data.length, `${await storage.size(key)}`);
  const mid = await storage.getRange(key, 1024 * 1024, 4096);
  ok('getRange 返回请求长度', !!mid && mid.length === 4096, `${mid?.length}`);
  ok('getRange 内容逐字节正确', !!mid && mid.equals(data.subarray(1024 * 1024, 1024 * 1024 + 4096)));
  const tail = await storage.getRange(key, data.length - 10, 1000);      // 越过文件尾：截断而不是报错
  ok('getRange 越界部分被截断', !!tail && tail.length === 10 && tail.equals(data.subarray(data.length - 10)));
  const viaStream = await storage.stream(key, { start: 500, end: 699, size: data.length });
  const chunks = [];
  for await (const c of viaStream.stream) chunks.push(c);
  ok('stream() 区间与 getRange 一致', Buffer.concat(chunks).equals(data.subarray(500, 700)));
  const missing = await openStorageZip(storage, 'unzip-test/none.zip').then(() => null, e => e.message);
  ok('包不在对象存储里时给出可读错误', /压缩包|不存在|清理/.test(String(missing)), String(missing).slice(0, 40));
  await storage.remove(key);
  ok('remove 后区间读取返回空', (await storage.getRange(key, 0, 10)) === null);
  /* 分块上传（本地驱动）：分片落临时区，合并后与原字节一致 */
  const upKey = 'unzip-test/mp.bin';
  const mp = await storage.mpCreate(upKey);
  const halves = [data.subarray(0, 1024 * 1024), data.subarray(1024 * 1024)];
  const p1 = await storage.mpPut(upKey, mp.uploadId, 1, halves[0]);
  const p2 = await storage.mpPut(upKey, mp.uploadId, 2, halves[1]);
  const listed = await storage.mpParts(upKey, mp.uploadId);
  ok('分块上传可列出已收分片', listed.length === 2 && listed[1].number === 2, `parts=${listed.length}`);
  await storage.mpComplete(upKey, mp.uploadId, [{ number: 1, etag: p1.etag }, { number: 2, etag: p2.etag }]);
  ok('合并后的字节与原始数据一致', (await storage.getRange(upKey, 0, data.length))?.equals(data));
  await storage.remove(upKey);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exitCode = fail ? 1 : 0;
