/**
 * 未导入就使用的跨模块标识符体检（只读扫描，两遍）。
 *
 * 第一遍（调用形态）：某处调用了别的模块导出的 toastOk / toStrictNum 等，但本文件 import 列表里漏了它
 *   —— 语法检查通得过，运行到那一行才 ReferenceError。
 *   前端（web/js）与后端（server/**）都要扫：漏导入这件事和语言层无关，
 *   后端漏一个 util 函数会变成接口 500，比前端更隐蔽（本条正是被后端一次真实漏导入倒逼扩围的）。
 * 第二遍（常量出处）：用了全大写常量却没有出处 —— 字典类常量不是"调用"，第一遍抓不到。
 *   真实回归：任务 #73 把中文标签收口到域字典后，big-import.js 的条目状态下拉里仍留着 `ITEM_STATUS[k]`，
 *   本地那份已删、域字典导出的是 `itemStatusLabel()`，`node --check` 通过，
 *   直到管理员点开作业清单才炸 ReferenceError。这一遍当场能锁死这一类改动没改净。
 *
 * 用法：node scripts/check-undefined-imports.mjs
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
/** 收集每个模块导出的标识符 */
const exportsOf = new Map();
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const raw of m[1].split(',')) {
      const n = raw.trim().split(/\s+as\s+/).pop().trim();
      if (n) names.add(n);
    }
  }
  if (/\bexport\s+default\b/.test(src)) names.add('default');
  exportsOf.set(f, names);
}

/** 声明形态：import 名、const/let/var、函数与类声明、对象解构、catch、参数表里的名字 */
const declaredIn = src => {
  const set = new Set();
  for (const m of src.matchAll(/import\s*(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))?\s*(?:,\s*\{([^}]*)\})?\s*from/g)) {
    for (const grp of [m[1], m[2], m[3]]) {
      if (!grp) continue;
      for (const raw of grp.split(',')) {
        const n = raw.trim().split(/\s+as\s+/).pop().trim();
        if (n) set.add(n);
      }
    }
  }
  for (const m of src.matchAll(/(?:const|let|var)\s*\{([^}]*)\}/g)) {
    for (const raw of m[1].split(',')) { const n = raw.split(':').pop().trim(); if (n) set.add(n); }
  }
  for (const m of src.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) set.add(m[1]);
  /* 一行声明多个：`const KEY_LEN = 32, SALT_LEN = 16;` 只按逗号再切一遍，
     否则第二项之后所有名字都被当成"没有出处"（本条第一次跑就误报了 SALT_LEN） */
  for (const m of src.matchAll(/(?:const|let|var)\s+([^;\n]+)/g)) {
    for (const seg of m[1].split(',')) {
      const n = seg.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (n) set.add(n[1]);
    }
  }
  for (const m of src.matchAll(/(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) set.add(m[1]);
  /* 对象字面量里的方法定义（`async sha256(k) { ... }`、`get range() { ... }`）。
     文本级扫描分不清"这是属性名"还是"这是调用同名的自由函数"，
     于是把方法名当作本文件已声明——按"宁可漏报不要误报"的既定原则处理，
     否则每个驱动对象都会因为实现了 put/get/sha256 这类与工具函数同名的方法而误报一片。 */
  for (const m of src.matchAll(/^[ \t]*(?:async\s+|get\s+|set\s+|\*\s*)?([A-Za-z_$][\w$]*)\s*\([^({;]*\)\s*\{/gm)) set.add(m[1]);
  /* 函数参数（含箭头函数与解构参数）：粗粒度收集所有形参位里的标识符 */
  for (const m of src.matchAll(/(?:function\s*[\w$]*\s*)?\(([^()]*)\)\s*(?:=>|\{)/g)) {
    for (const raw of m[1].split(',')) {
      const n = raw.trim().replace(/[=?].*$/, '').replace(/^\.\.\./, '').replace(/[{}\[\]]/g, ' ').trim();
      for (const part of n.split(/\s+/)) if (/^[A-Za-z_$][\w$]*$/.test(part)) set.add(part);
    }
  }
  for (const m of src.matchAll(/([A-Za-z_$][\w$]*)\s*=>/g)) set.add(m[1]);
  for (const m of src.matchAll(/catch\s*\(\s*([A-Za-z_$][\w$]*)/g)) set.add(m[1]);
  return set;
};

const problems = [];
/**
 * 太通用的名字不参与判定：这些在别的模块里往往同时是对象方法或本地同名函数
 * （storage.get(...)、db.tx(...)、ui.stat(...)），文本级扫描分不清，硬判就是误报一堆。
 * 真正会被漏掉的体检目标是 toStrictNum / toastOk / empty 这类"项目自定义的具名导出"。
 */
const IGNORE = new Set(['get', 'set', 'has', 'delete', 'clear', 'size', 'key', 'value', 'of', 'all', 'run', 'tx',
  'post', 'patch', 'del', 'form', 'read', 'write', 'close', 'open', 'list', 'send', 'call', 'render',
  'title', 'body', 'data', 'name', 'type', 'id', 'ok', 'err', 'log', 'info', 'warn', 'start', 'stop', 'use', 'on']);
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const declared = declaredIn(src);
  const rel = path.relative(BASE, f).replace(/\\/g, '/');
  for (const [mod, names] of exportsOf) {
    if (mod === f) continue;
    for (const n of names) {
      if (n === 'default' || IGNORE.has(n) || declared.has(n)) continue;
      const used = new RegExp('(?:^|[^.\\w$])' + n.replace(/\$/g, '\\$') + '\\s*\\(').test(src);
      if (used) problems.push(`${rel} 调用了 ${path.relative(BASE, mod).replace(/\\/g, '/')} 导出的 ${n}()，但本文件未导入也未声明`);
    }
  }
}

if (!problems.length) console.log('[OK] 未发现「未导入就调用」的跨模块标识符');
else { console.log(`发现 ${problems.length} 处：`); for (const p of problems) console.log('  - ' + p); process.exitCode = 1; }

/* ================= 第二遍：全大写常量（字典表/上限表）必须查得到出处 =================
 * 上面那一遍只认"函数调用"，字典类常量不是调用，于是这一类回归它抓不到：
 * 任务 #73 把中文标签收口到域字典后，big-import.js 的条目状态下拉里还留着 `ITEM_STATUS[k]`
 * ——本地字典已经删了、域字典导出的是 itemStatusLabel()，语法检查通得过，
 * 直到管理员点开作业清单才炸 ReferenceError。这一遍专抓"用了却没有出处的大写常量"。
 *
 * 判定故意保守（宁可漏报不要误报）：
 *   · 先剥掉注释与字符串字面量，模板串整段替换，避免 `'%PDF'`、"Content-Type" 这类被当成标识符；
 *   · 只认 [A-Z][A-Z0-9_]{2,}（全大写），Uint8Array / toStrictNum 这类混合大小写一律不管；
 *   · 前面是 . 的一律跳过（Math.PI、process.env.PORT 是属性名，不是变量）；
 *   · 后面紧跟 : 的一律跳过（{ PORT: '...' } 是对象键，不是变量）；
 *   · 本文件声明过的、任一模块导出的、以及下面白名单里的全局名，都算有出处。
 */
/**
 * 去注释、去字符串、去正则字面量。
 * 三种都要处理：SQL 与提示文案在字符串里，错误码在正则字面量里，
 * 而 `// 幂等：IF NOT EXISTS` 这种行尾注释里全是关键字——不剥就一条条变成误报。
 * 顺序：块注释 → 字符串 → 模板串（含 ${} 里的嵌套模板串）→ 正则字面量 → 行注释（剥完字符串后剩下的 // 才是真注释）。
 * 正则字面量的识别保守：要求中间不含空格与换行，因此 `a / b` 这类除法不会被误当成正则吃掉。
 * 模板串不能用一条正则解决：`${x === 'a' ? \`A DROP TABLE B\` : 'c'}` 这种嵌套写法里，
 * 内层反引号会让正则把外层串提前截断，剩下的 SQL 关键字全暴露在代码区——曾经误报 6 条。
 */
const stripTemplates = src => {
  let out = '';
  for (let i = 0; i < src.length;) {
    if (src[i] !== '`') { out += src[i++]; continue; }
    let j = i + 1, depth = 0;
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue; }
      if (src[j] === '$' && src[j + 1] === '{') { depth++; j += 2; continue; }
      if (src[j] === '{' && depth > 0) { depth++; j++; continue; }
      if (src[j] === '}' && depth > 0) { depth--; j++; continue; }
      if (src[j] === '`' && depth === 0) break;
      j++;
    }
    out += '``';
    i = j + 1;
  }
  return out;
};
const stripLiterals = src => stripTemplates(src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
  .replace(/"(?:[^"\\\n]|\\.)*"/g, '""'))
  .replace(/(^|[=(,:[!&|?{};]\s*)\/(?:[^\\/ \n]|\\.)+\/[gimsuy]*/g, '$1 RE ')
  .replace(/^[ \t]*\/\/.*$/gm, ' ')
  .replace(/([^:])\/\/[^\n]*/g, '$1 ');

/** 语言与浏览器里本来就存在的全大写名、SQL 关键字、以及只作为属性/键出现的词 */
const GLOBAL_UPPER = new Set(['NaN', 'JSON', 'Math', 'URL', 'DOM', 'API', 'SQL', 'HTML', 'HTTP', 'HTTPS', 'URI', 'PDF',
  'ZIP', 'CSV', 'XML', 'XLSX', 'ID', 'MB', 'KB', 'GB', 'UI', 'SPA', 'OSS', 'COS', 'OK', 'ERR', 'GET', 'POST', 'PUT',
  'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'TRACE', 'UNAUTHORIZED', 'NOT_FOUND', 'CONFLICT', 'BAD_REQUEST', 'TRUE', 'FALSE', 'NULL',
  'AND', 'OR', 'NOT', 'EXISTS', 'BEGIN', 'UNIQUE', 'WHERE', 'SELECT', 'INSERT', 'UPDATE', 'ASCII', 'UTF', 'CJK', 'RSS']);

const projectExports = new Set();
for (const names of exportsOf.values()) for (const n of names) projectExports.add(n);

const loose = [];
for (const f of files) {
  const src = stripLiterals(fs.readFileSync(f, 'utf8'));
  const declared = declaredIn(src);
  const rel = path.relative(BASE, f).replace(/\\/g, '/');
  for (const m of src.matchAll(/(?<![.$\w])([A-Z][A-Z0-9_]{2,})(?![\w$])(?! *:)/g)) {
    const n = m[1];
    if (declared.has(n) || projectExports.has(n) || GLOBAL_UPPER.has(n)) continue;
    loose.push(`${rel} 用了大写出处的常量 ${n}，但它既不是本文件声明、也不是任何模块导出的名字`);
  }
}

if (!loose.length) console.log('[OK] 未发现「没有出处的大写常量」（字典/上限表都有来源）');
else { console.log(`发现 ${loose.length} 处：`); for (const p of loose) console.log('  - ' + p); process.exitCode = 1; }

