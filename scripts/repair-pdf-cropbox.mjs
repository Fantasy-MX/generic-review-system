/**
 * 存量修复：PDF 页面字典里的“零面积 CropBox”。
 *
 * 背景（2026-11-26 实际案例）：导出工具把封面页写成 `/CropBox [ 0 0 0 0 ]`，
 * Chromium/PDFium 把该页按 0×0 渲染，专家端表现为“前两页缺失/空白”；
 * 其它阅读器回退到 MediaBox，于是看起来“管理员端正常”。
 *
 * 新上传的文件已在入库链（server/services/material.mjs → lib/pdf-box.mjs）自动归一；
 * 本脚本只修**已经落库**的字节。做法与 replaceCurrentVersion 同一纪律：
 *   读旧对象 → 等长替换零面积 CropBox（内容流不动）→ 按新哈希写新对象 → 更新版本行。
 * 存储键随内容变，预览页按 content_tag 缓存的那份旧字节因此自然失效。
 *
 * 用法：
 *   node scripts/repair-pdf-cropbox.mjs           # 只体检，列出受影响版本
 *   node scripts/repair-pdf-cropbox.mjs --apply   # 真写库（建议先停服务或确认无导入在跑）
 *
 * 只处理字面量页面字典；压进对象流的页面字典看不到，原样跳过。
 */
import { db, initDb, drainDb } from '../server/db/index.mjs';
import { getStorage, buildKey, digestAsync } from '../server/lib/storage.mjs';
import { fixZeroAreaCropBox } from '../server/lib/pdf-box.mjs';

const APPLY = process.argv.includes('--apply');

await initDb();
const storage = await getStorage();
const rows = await db.all(
  `SELECT v.id, v.material_id, p.batch_id, v.project_id, v.ver_no, v.ext, v.storage_key, v.preview_key, v.sha256,
          v.is_current, m.kind, m.name
     FROM material_version v
     JOIN material m ON m.id = v.material_id
     JOIN project p ON p.id = v.project_id
    ORDER BY v.created_at`
);

let checked = 0, hit = 0, repaired = 0, failed = 0, conflicts = 0;
/** 只删确属本次写入且没有任何版本行引用的新对象；CAS 失败时对象可能已被另一修复进程采用。 */
async function removeIfUnreferenced(key) {
  const ref = await db.get(`SELECT (SELECT COUNT(*) FROM material_version WHERE storage_key = ?)
      + (SELECT COUNT(*) FROM material_version WHERE preview_key = ?) AS c`, [key, key]);
  if (Number(ref?.c || 0) === 0) await storage.remove(key).catch(() => {});
}
for (const row of rows) {
  const jobs = [];
  if (String(row.ext || '').toLowerCase() === 'pdf' && row.storage_key) {
    jobs.push({ col: 'storage_key', key: row.storage_key, kind: row.kind });
  }
  if (row.preview_key) {
    jobs.push({ col: 'preview_key', key: row.preview_key, kind: `preview-${String(row.material_id).slice(0, 6)}` });
  }
  for (const job of jobs) {
    checked += 1;
    let raw;
    try { raw = await storage.get(job.key); } catch (e) { console.log(`  ! 读取失败 ${job.key}: ${e.message}`); failed += 1; continue; }
    if (!raw || !raw.length) { console.log(`  ! 对象为空/不存在 ${job.key}`); failed += 1; continue; }
    const buf = Buffer.from(raw);
    const { fixed } = fixZeroAreaCropBox(buf);
    if (!fixed) continue;
    hit += 1;
    console.log(`  · ${row.name} / v${row.ver_no} / ${job.col}：${fixed} 处零面积 CropBox${APPLY ? '，修复中…' : '（dry-run）'}`);
    if (!APPLY) continue;
    let pendingKey = null;
    try {
      const hash = await digestAsync(buf);
      const key = buildKey({ batchId: row.batch_id, projectId: row.project_id, kind: job.kind, verNo: row.ver_no, ext: 'pdf', hash });
      await storage.put(key, buf);
      pendingKey = key;
      /* CAS：只更新"读到的还是同一份"的版本行。与覆盖导入/伴生件替换并发时，
         不能拿旧字节把别人刚写进去的新内容盖回去（审查报告 M-02）。 */
      const upd = job.col === 'storage_key'
        ? await db.run('UPDATE material_version SET storage_key = ?, sha256 = ?, size_bytes = ? WHERE id = ? AND storage_key = ? AND sha256 = ?',
          [key, hash, buf.length, row.id, job.key, row.sha256])
        : await db.run('UPDATE material_version SET preview_key = ? WHERE id = ? AND preview_key = ?',
          [key, row.id, job.key]);
      if (!Number(upd?.changes)) {
        await removeIfUnreferenced(key);
        conflicts += 1;
        console.log(`  ! ${row.name} / v${row.ver_no} 在读取后被其他写入更新，已跳过（未覆盖新内容）`);
        continue;
      }
      if (key !== job.key) {
        /* 旧对象**保留不删**：修复之前生成的每日备份，清单里引用的还是旧键——
           删掉旧对象，那些备份就再也无法完整还原这份材料（verifyBackup 会报对象缺失）。
           留着只是一份孤儿残留，比弄坏备份链划算得多。 */
        console.log(`    旧对象保留：${job.key}`);
      }
      repaired += 1;
    } catch (e) {
      if (pendingKey) await removeIfUnreferenced(pendingKey);
      failed += 1;
      console.log(`  ! 修复失败 ${job.key}: ${e.message}`);
    }
  }
}

console.log(`\n扫描 ${checked} 个 PDF 对象，命中 ${hit} 个，${APPLY ? `已修复 ${repaired} 个` : '未写入（dry-run）'}，跳过并发冲突 ${conflicts} 个，失败 ${failed} 个。`);
if (!APPLY && hit) console.log('确认无误后加 --apply 执行写入。');
if (APPLY && failed) process.exitCode = 1;
await drainDb();
