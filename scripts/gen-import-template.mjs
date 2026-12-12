/**
 * 生成两份导入模板到 templates/ 目录，供离线分发或随文档打包：
 *   成果信息汇总表-导入模板.xlsx      （单表导入与压缩包导入共用）
 *   建组-评委-派发-导入模板.xlsx      （分组与派发的三步一次导入）
 * 界面里「下载导入模板」走的是 GET /api/export/import-template 与 /api/groups/panel-template，
 * 与本脚本共用同一套生成函数，因此模板列名与解析器的别名表永远一致。
 *
 * 用法：npm run tpl:import   （或 node scripts/gen-import-template.mjs）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildImportTemplate, buildPanelTemplate } from '../server/services/xlsx-export.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'templates');

const files = [
  ['成果信息汇总表-导入模板.xlsx', buildImportTemplate()],
  ['建组-评委-派发-导入模板.xlsx', buildPanelTemplate()],
];

fs.mkdirSync(OUT, { recursive: true });
for (const [name, buf] of files) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error(`${name} 生成失败：返回内容为空`);
  fs.writeFileSync(path.join(OUT, name), buf);
  console.log(`✔ ${name} — ${buf.length} 字节`);
}
console.log(`模板已写入 ${OUT}`);
