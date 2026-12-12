import { titleKey } from './import-contract.mjs';

export const THRESHOLD = 0.72;
/** 机构后缀：匹配时保留原样，但允许对方缺失（用去后缀形态做二次比较） */
const SUFFIX_TOKENS = ['学院', '大学', '学部', '学校', '中心', '研究院'];

const toHalf = s => String(s ?? '')
  .replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  .replace(/\u3000/g, ' ');

/** 各类破折号/连接符统一为 '-' */
const DASHES = /[\u02D7\u2010\u2011\u2012\u2013\u2014\u2015\u2043\u2212\u2E3A\u2E3B\u31C0\u31D1\uFF0D\uFF1F\uFF65]/g;

/**
 * 匹配用归一化：全角转半角 → 破折号统一 → 小写 → 去空白 → 去标点括号（只留汉字/字母/数字/'-'）。
 * dash=保留连接符，plain=再去掉 '-'（写不写连接符不影响判定），nosuffix=去掉机构后缀。
 */
export function normText(s) {
  let t = toHalf(s).replace(DASHES, '-').toLowerCase();
  t = t.replace(/[\s\u00A0]+/g, '');
  t = t.replace(/[^0-9a-z\u4E00-\u9FFF-]/g, '');
  const dash = t;
  const plain = t.replace(/-/g, '');
  let nosuffix = plain;
  for (const tk of SUFFIX_TOKENS) nosuffix = nosuffix.split(tk).join('');
  return { dash, plain, nosuffix };
}

export const extOfName = name => {
  const i = String(name).lastIndexOf('.');
  return i > 0 ? String(name).slice(i + 1).toLowerCase() : '';
};
export const stripExt = name => {
  const i = String(name).lastIndexOf('.');
  return i > 0 ? String(name).slice(0, i) : String(name || '');
};

/** Levenshtein 距离（按码点比较，中文与生僻字不会被代理对拆坏） */
export function levenshtein(a, b) {
  const x = Array.from(String(a ?? ''));
  const y = Array.from(String(b ?? ''));
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  let cur = new Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= y.length; j++) {
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    }
    const sw = prev; prev = cur; cur = sw;
  }
  return prev[y.length];
}

/** 相似度 = 1 - 编辑距离 / 较长串长度 */
export function similarity(a, b) {
  const x = Array.from(String(a ?? ''));
  const y = Array.from(String(b ?? ''));
  if (!x.length && !y.length) return 1;
  if (!x.length || !y.length) return 0;
  return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}


export const round3 = v => Math.round(v * 1000) / 1000;

/* ================= 匹配算法 ================= */

/** 包含关系是否成立：被包含部分长度 ≥6 或含第一完成人姓名（过短子串不算命中，避免误挂） */
export function containmentHit(shorter, longer, namePlain) {
  if (!shorter || !longer || !longer.includes(shorter)) return false;
  return shorter.length >= 6 || !!(namePlain && namePlain.length >= 2 && shorter.includes(namePlain));
}

/**
 * 单个文件夹对期望键的多级打分，取第一个命中的级别：
 *   1) 完全相等 → 1.0
 *   2) 包含关系 → 0.9（省略校名前缀这类常见写法）
 *   3) 编辑距离相似度 ≥0.75 → 实际比值（错别字、多/少字）
 *   4) 姓名精确命中 + 单位相似度 ≥0.6 → 0.8
 * 「大学/学院/中心」等后缀允许缺失：再用去后缀形态比较一次，结果小幅折减以免只靠省后缀拿高分。
 */
export function scoreFolder(key, folder) {
  if (!key || !key.plain || !folder.plain) return null;
  const namePlain = key.namePlain;

  if (folder.plain === key.plain) return { score: 1, how: '文件夹名与「推荐单位-第一完成人」完全一致' };

  /* 末尾带序号的文件夹（「推荐单位-401」）是最常见的第二种命名习惯，但它的编辑距离
     会被"序号 vs 姓名"这段差异拖到阈值以下——单位名越短越明显（例如三个字的校名），
     于是同一份包里的材料会因为学校名字长短而挂得上或挂不上。
     这里单独认一次"序号精确命中"：序号必须与本行一致，单位名还要过一个宽松核对，
     避免把别的单位同序号（不同届次混包）的文件夹挂上来。 */
  const seqTail = String(folder.dash || '').match(/-(\d{1,8})$/);
  if (key.seq && seqTail && seqTail[1] === key.seq) {
    const unitPart = normText(folder.dash.slice(0, seqTail.index)).plain;
    const unitOk = !!unitPart && !!key.unitPlain
      && (key.unitPlain === unitPart || key.unitPlain.includes(unitPart) || unitPart.includes(key.unitPlain)
        || similarity(key.unitPlain, unitPart) >= 0.6);
    if (unitOk) return { score: 0.95, how: '文件夹名末尾序号与本行一致，且推荐单位吻合' };
  }

  if (containmentHit(folder.plain, key.plain, namePlain) || containmentHit(key.plain, folder.plain, namePlain)) {
    return { score: 0.9, how: '文件夹名与期望键构成包含关系（省略了单位名称前缀）' };
  }
  if (key.nosuffix && folder.nosuffix && (
    containmentHit(folder.nosuffix, key.nosuffix, namePlain) || containmentHit(key.nosuffix, folder.nosuffix, namePlain))) {
    return { score: 0.88, how: '文件夹名与期望键构成包含关系（同时省略了学院/大学等后缀）' };
  }

  let lev = similarity(key.plain, folder.plain);
  let bySuffix = false;
  if (key.nosuffix && folder.nosuffix) {
    const alt = similarity(key.nosuffix, folder.nosuffix) - 0.02;
    if (alt > lev) { lev = alt; bySuffix = true; }
  }
  if (lev >= 0.75) {
    return { score: round3(Math.min(0.99, lev)), how: `编辑距离相似度 ${Math.round(lev * 100)}%${bySuffix ? '（按去机构后缀比较）' : ''}` };
  }

  const di = folder.dash.lastIndexOf('-');
  const nameFromDash = di > 0 && di < folder.dash.length - 1 ? folder.dash.slice(di + 1) : null;
  const nameHit = !!(namePlain && namePlain.length >= 2
    && ((nameFromDash && (nameFromDash === namePlain || nameFromDash.includes(namePlain))) || folder.plain.includes(namePlain)));
  if (nameHit) {
    const unitPart = normText(di > 0 ? folder.dash.slice(0, di) : folder.dash.replace(namePlain, '')).plain;
    let unitSim = unitPart ? similarity(key.unitPlain, unitPart) : 0;
    // 单位名被截断（只写院名不含校名）按包含关系给到 0.9 量级
    if (unitPart && (key.unitPlain.includes(unitPart) || unitPart.includes(key.unitPlain))) unitSim = Math.max(unitSim, 0.9);
    if (unitSim >= 0.6) return { score: 0.8, how: `第一完成人姓名精确命中，单位相似度 ${Math.round(unitSim * 100)}%` };
  }
  return null;
}

/** 一行的候选文件夹（分数降序；并列取文件夹名更长的） */
export function candidatesOf(key, folders) {
  const out = [];
  for (const f of folders) {
    const s = scoreFolder(key, f);
    if (s && s.score >= THRESHOLD) out.push({ folder: f, score: s.score, how: s.how });
  }
  out.sort((a, b) => b.score - a.score || b.folder.plain.length - a.folder.plain.length || a.folder.name.localeCompare(b.folder.name));
  return out;
}

/** 最接近但没达标的文件夹，写进原因里便于人工判断 */
export function nearestMissText(row, folders) {
  if (!folders.length) return '压缩包内未找到任何材料文件夹';
  let best = null;
  for (const f of folders) {
    const s = similarity(row.key.plain, f.plain);
    if (!best || s > best.s) best = { f, s };
  }
  return `最接近的文件夹「${best.f.name}」相似度仅 ${Math.round(best.s * 100)}%，低于阈值 ${Math.round(THRESHOLD * 100)}%`;
}

/**
 * 分配：一个文件夹只能匹配一行。
 * 先到先得，更高分可抢占；被抢占的行退回未匹配并在下一轮重找其他文件夹（最多 3 轮）。
 *
 * 最后再做一道"歧义保护"：如果某个文件夹被 X 行拿走，而另一行 Y 对它的评分明显更高
 * （差 ≥0.10，例如 Y 是完全一致、X 只是编辑距离 85%），说明这两个文件夹很可能同指一项评审对象
 * （全角/半角、多打一个空格、少写"学院"等）。此时宁可把低置信的那一侧退回"交人工确认"，
 * 也不能把近似重名评审对象的文件夹跨挂到别的项目上——挂错材料比不挂严重得多。
 */
export function assignFolders(rows, folders) {
  const owner = new Map();          // folder.path -> { row, score }
  let queue = rows.filter(r => r.key && r.key.plain);
  let guard = 0;

  while (queue.length && guard < 3) {
    guard += 1;
    const displaced = [];
    for (const row of queue) {
      const cands = candidatesOf(row.key, folders);
      row.cands = cands;
      for (const c of cands) {
        const cur = owner.get(c.folder.path);
        if (cur && cur.row.row_no === row.row_no) continue;
        if (cur) {
          if (c.score > cur.score + 1e-9) {           // 抢占：原占用行退回未匹配
            owner.delete(c.folder.path);
            cur.row.match = null;
            displaced.push(cur.row);
            row.match = c;
            owner.set(c.folder.path, { row, score: c.score });
            break;
          }
          continue;                                     // 被更高分的行占着，试下一个候选
        }
        owner.set(c.folder.path, { row, score: c.score });
        row.match = c;
        break;
      }
    }
    queue = displaced.filter(r => r.cands && r.cands.length);
  }

  /* 歧义保护：把"明显更该属于别的项目"的文件夹退回人工确认 */
  const byFolder = new Map();
  for (const row of rows) {
    for (const c of (row.cands || [])) {
      if (!byFolder.has(c.folder.path)) byFolder.set(c.folder.path, []);
      byFolder.get(c.folder.path).push({ row, score: c.score });
    }
  }
  for (const [path, list] of byFolder) {
    const cur = owner.get(path);
    if (!cur) continue;
    const better = list.filter(x => x.row !== cur.row && x.score >= cur.score + 0.10)
      .sort((a, b) => b.score - a.score)[0];
    if (!better) continue;
    const f = folders.find(x => x.path === path);
    if (f) f.ambiguous = { seq: better.row.recommend_seq ?? better.row.row_no, title: better.row.title || '', score: better.score };
    owner.delete(path);
    cur.row.match = null;
    cur.row.ambiguous_to = f ? f.ambiguous : null;
  }

  for (const row of rows) {
    if (row.match) continue;
    if (row.ambiguous_to) {
      row.unmatched_reason = `最匹配的文件夹「${row.cands?.[0]?.folder.name || ''}」其实与推荐序号 ${row.ambiguous_to.seq}「${row.ambiguous_to.title}」${Math.round(row.ambiguous_to.score * 100)}% 一致，被它拿走后本行只剩低置信候选；为避免把近似重名评审对象的材料挂错项目，本次不挂接，请核对文件夹命名后重导`;
      continue;
    }
    const best = (row.cands || [])[0] || null;
    row.unmatched_reason = row.key && row.key.plain
      ? (best
        ? `候选文件夹「${best.folder.name}」相似度 ${Math.round(best.score * 100)}%，但已归属第 ${owner.get(best.folder.path)?.row.row_no ?? '其他'} 行`
        : nearestMissText(row, folders))
      : '推荐单位或第一完成人姓名为空，无法构造「推荐单位-第一完成人」匹配键';
  }
  return owner;
}

/* ================= 库内已有评审对象识别 ================= */

export function findExisting(row, projects) {
  if (row.recommend_seq !== null && row.recommend_seq !== undefined) {
    const hits = projects.filter(p => p.recommend_seq !== null && p.recommend_seq !== undefined && Number(p.recommend_seq) === Number(row.recommend_seq));
    if (hits.length === 1) return { project: hits[0], how: '单位推荐序号相同' };
    /* 推荐序号允许重复（单位内部相对排序）。命中多项时不能"取第一条"——
       那会把材料挂到错误的评审对象上。先用评审对象名称、再用「推荐单位+第一完成人」做唯一区分，
       仍无法区分就交人工，绝不静默选一条。 */
    if (hits.length > 1) {
      const byTitle = row.titlePlain ? hits.filter(p => titleKey(p.title) === row.titlePlain) : [];
      if (byTitle.length === 1) return { project: byTitle[0], how: '推荐序号在本届次重复，按评审对象名称唯一定位' };
      const byKey = row.key && row.key.namePlain && row.key.unitPlain
        ? hits.filter(p => p.unitPlain === row.key.unitPlain && p.namePlain === row.key.namePlain) : [];
      if (byKey.length === 1) return { project: byKey[0], how: '推荐序号在本届次重复，按推荐单位与第一完成人唯一定位' };
      return { ambiguous: true, how: `推荐序号 ${row.recommend_seq} 在本届次对应 ${hits.length} 项评审对象，表内名称/完成人无法唯一区分` };
    }
  }
  if (row.titlePlain) {
    const hit = projects.find(p => titleKey(p.title) === row.titlePlain);
    if (hit) return { project: hit, how: '评审对象名称一致' };
    let best = null;
    for (const p of projects) {
      const s = similarity(row.titlePlain, titleKey(p.title));
      if (s >= 0.9 && (!best || s > best.s)) best = { p, s };
    }
    /* 相似名不是同一项目：自动覆盖/挂接必须只认唯一精确键，模糊命中交人工确认。 */
    if (best) return { ambiguous: true, how: `评审对象名称与「${best.p.title}」高度相似（${Math.round(best.s * 100)}%），请确认是否为同一项目` };
  }
  if (row.key && row.key.namePlain && row.key.unitPlain) {
    const hit = projects.find(p => p.unitPlain === row.key.unitPlain && p.namePlain === row.key.namePlain);
    if (hit) return { project: hit, how: '推荐单位与第一完成人一致' };
  }
  return null;
}

