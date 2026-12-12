/**
 * 具名导入体检：找出 import { a, b } from '…' 里没再被使用的名字，以及未使用的顶层常量。
 * 前端（web/js）与后端（server/**）一起扫——死导入在两侧都是"下次改动时误导人"的源头。
 * 只读扫描，不改文件。用法：node scripts/check-unused-imports.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOTS = [path.join(BASE, 'web', 'js'), path.join(BASE, 'server')];
const files = [];
const walk = d => {
  if (!fs.existsSync(d)) return;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|mjs)$/.test(e.name)) files.push(p);
  }
};
for (const r of ROOTS) walk(r);

/**
 * 只去注释，不去字符串：本项目大量把变量插值写在模板字符串里
 * （如 `#/${ROLE_HOME[role]}`），剥掉字符串会把真实使用误判成未使用。
 * 代价是「只在注释里提到的名字」会被算作已使用，对体检来说这种漏报是可接受的。
 */
const stripNoise = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

/**
 * 用字符类做词边界，绕开 \b 在多层转义下被解释成退格符的坑。
 * 名字前面允许"SpreadElement"（`...EXPERT_MAT_KEYS`、`{...j(row, {})}`）：
 * 只排一个点会把这些真实使用误判成"未使用导入"，第一个 linter 就这么误报过。
 */
const usedSomewhere = (hay, needle) => {
  const safe = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|[^A-Za-z0-9_$.]|(?<=\\.\\.))' + safe + '(?:$|[^A-Za-z0-9_$])').test(hay);
};

const report = [];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const rel = path.relative(BASE, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*(['"])[^'"]+\2/g)) {
    const withoutThisImport = src.slice(0, m.index) + src.slice(m.index + m[0].length);
    const code = stripNoise(withoutThisImport);
    for (const raw of m[1].split(',')) {
      const name = raw.trim().split(/\s+as\s+/).pop().trim();
      if (!name) continue;
      if (!usedSomewhere(code, name)) report.push(`${rel}  未使用导入 → ${name}`);
    }
  }
  for (const m of src.matchAll(/^const\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]{0,120});/gm)) {
    const name = m[1];
    const code = stripNoise(src.replace(m[0], ''));
    if (/^export\s/.test(m[0])) continue;
    if (!usedSomewhere(code, name)) report.push(`${rel}  未使用常量 → ${name}`);
  }
}

if (!report.length) console.log('[OK] 未发现未使用的具名导入或顶层常量');
else {
  console.log(`发现 ${report.length} 处：`);
  for (const r of report) console.log('  - ' + r);
  process.exitCode = 1;
}
