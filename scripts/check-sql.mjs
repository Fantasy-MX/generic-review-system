/**
 * SQLite SQL 静态体检（不连库、纯文本解析）：
 *   1. INSERT INTO t (列…) VALUES (?,?…) —— 列数与占位符数必须相等
 *   2. 禁用容易绕过业务判据的写法：INSERT OR REPLACE/IGNORE、REPLACE INTO、ON CONFLICT
 *   3. SELECT 星号分级：业务服务层查 account 一律拦下，其余只报数
 *   4. schema.sqlite.sql 的表、索引与外键引用完整性
 * 用法：node scripts/check-sql.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server');
const files = [];
const walk = dir => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.mjs')) files.push(p);
  }
};
walk(SERVER);

const problems = [];
const BANNED = [
  [/INSERT\s+OR\s+(REPLACE|IGNORE)/i, '会绕过先查后写与唯一约束判据，请改「先查后写 + 唯一索引兜底」'],
  [/\bON\s+CONFLICT\b/i, '本项目统一先查后写，不依赖 UPSERT 分支'],
  [/\bREPLACE\s+INTO\b/i, '会删除并重建行，可能绕过外键与审计语义'],
  [/\bIS\s+\?/i, '空值参数判断请显式写 IS NULL 或 = ?，避免歧义'],
  /* SQLite 其实支持 GROUP_CONCAT，但它的聚合顺序不受控：同一批数据两次查询可能给出
     「张三、李四」和「李四、张三」，凡是拼出来要给人看或要比对的串（完成人、专家名单）
     都必须在 JS 侧按确定顺序拼，所以这条仍然禁用。 */
  [/GROUP_CONCAT\s*\(/i, 'GROUP_CONCAT 的拼接顺序不受控，请在 JS 侧按确定顺序拼接'],
];

const splitTop = s => {
  const out = []; let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
};
const stripJsComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
  .map(l => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');

let inspected = 0;
for (const f of files) {
  const src = stripJsComments(fs.readFileSync(f, 'utf8'));
  const rel = path.relative(SERVER, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/(?:INSERT\s+INTO\s+([A-Za-z_][\w]*)\s*\(([^)]*)\)\s*VALUES\s*\(([^)]*)\))/gi)) {
    inspected++;
    const cols = splitTop(m[2]).length;
    const ph = splitTop(m[3]).length;
    const line = src.slice(0, m.index).split('\n').length;
    if (cols !== ph) problems.push(`${rel}:${line} INSERT ${m[1]} 列 ${cols} 个但占位符 ${ph} 个`);
    if (/[?]/.test(m[2])) problems.push(`${rel}:${line} INSERT ${m[1]} 的列清单里出现 ?`);
  }
  for (const [re, why] of BANNED) {
    for (const m of src.matchAll(new RegExp(re.source, re.flags.replace(/g/g, '') + 'g'))) {
      const line = src.slice(0, m.index).split('\n').length;
      problems.push(`${rel}:${line} 风险写法「${String(m[0]).slice(0, 40).replace(/\s+/g, ' ')}」—— ${why}`);
    }
  }
}
console.log(`扫描 ${files.length} 个文件，解析到 ${inspected} 条字面 INSERT 语句`);

const starHits = [];
for (const f of files) {
  const src = stripJsComments(fs.readFileSync(f, 'utf8'));
  const rel = path.relative(SERVER, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/SELECT\s+\*\s+FROM\s+([a-z_][\w]*)/gi)) starHits.push({ rel, table: m[1] });
}
const accountInServices = starHits.filter(x => x.table === 'account' && /^(services|lib)\//.test(x.rel));
const byTable = {};
for (const x of starHits) byTable[x.table] = (byTable[x.table] || 0) + 1;
for (const x of accountInServices) problems.push(`${x.rel} SELECT * FROM account —— 会把口令散列/盐带进查询结果，请只列用得到的列`);
console.log(`SELECT * 共 ${starHits.length} 处，按表：${Object.entries(byTable).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t}=${n}`).join(' ')}`);

const DB_DIR = path.join(path.dirname(SERVER), 'db');
const sql = fs.readFileSync(path.join(DB_DIR, 'schema.sqlite.sql'), 'utf8').replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
const CONSTRAINT_WORDS = /^(PRIMARY|UNIQUE|KEY|INDEX|FOREIGN|CHECK|CONSTRAINT|USING|FULLTEXT)\b/i;
const tableMatches = [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?`?(\w+)`?\s*\(([\s\S]*?)\n\)/g)];
const tables = new Map();
for (const m of tableMatches) {
  if (tables.has(m[1])) problems.push(`schema.sqlite.sql 重复定义表 ${m[1]}`);
  const cols = splitTop(m[2]).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean)
    .filter(x => !CONSTRAINT_WORDS.test(x)).map(x => (x.match(/^`?(\w+)`?/) || [])[1]).filter(Boolean);
  tables.set(m[1], new Set(cols));
}
const indexDefs = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?`?(\w+)`?\s+ON\s+`?(\w+)`?/g)];
const indexNames = new Set();
for (const m of indexDefs) {
  if (indexNames.has(m[1])) problems.push(`schema.sqlite.sql 重复定义索引 ${m[1]}`);
  indexNames.add(m[1]);
  if (!tables.has(m[2])) problems.push(`索引 ${m[1]} 指向不存在的表 ${m[2]}`);
}
const normAction = a => String(a || 'NO ACTION').toUpperCase().replace(/\s+/g, ' ').trim();
const fks = [];
for (const m of tableMatches) {
  const table = m[1];
  for (const raw of splitTop(m[2])) {
    const s = raw.trim().replace(/\s+/g, ' ');
    let col, ref, refCol, rest;
    const tableLevel = /(?:CONSTRAINT\s+`?\w+`?\s+)?FOREIGN KEY\s*\(`?(\w+)`?\)\s*REFERENCES\s+`?(\w+)`?\s*\(`?(\w+)`?\)([\s\S]*)$/i.exec(s);
    const inline = /REFERENCES\s+`?(\w+)`?\s*\(`?(\w+)`?\)([\s\S]*)$/i.exec(s);
    if (tableLevel) [col, ref, refCol, rest] = [tableLevel[1], tableLevel[2], tableLevel[3], tableLevel[4]];
    else if (inline) {
      col = (s.match(/^`?(\w+)`?\s/) || [])[1];
      if (!col || CONSTRAINT_WORDS.test(col)) continue;
      [ref, refCol, rest] = [inline[1], inline[2], inline[3]];
    } else continue;
    if (!tables.has(ref)) problems.push(`${table}.${col} 外键引用不存在的表 ${ref}`);
    else if (!tables.get(ref).has(refCol)) problems.push(`${table}.${col} 外键引用不存在的列 ${ref}.${refCol}`);
    fks.push(`${table}.${col}→${ref}.${refCol}:del=${normAction((/ON DELETE\s+(CASCADE|SET NULL|NO ACTION|RESTRICT)/i.exec(rest) || [])[1])}:upd=${normAction((/ON UPDATE\s+(CASCADE|SET NULL|NO ACTION|RESTRICT)/i.exec(rest) || [])[1])}`);
  }
}
console.log(`SQLite schema：表 ${tables.size} 张 · 索引 ${indexNames.size} 条 · 外键 ${fks.length} 条`);

if (!problems.length) console.log('[OK] 未发现 INSERT 列数/占位符不匹配、敏感字段查询、风险写法或 schema 引用缺失');
else { console.log(`[FAIL] ${problems.length} 处：`); for (const p of problems) console.log('  - ' + p); process.exitCode = 1; }
