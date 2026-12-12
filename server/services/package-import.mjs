import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { badRequest, conflict } from '../lib/errors.mjs';
import { readPackageFromBuffer, isPackageBuffer } from '../lib/archive.mjs';
import { digestAsync, getStorage } from '../lib/storage.mjs';
import { clean, newId, nowStr } from '../lib/util.mjs';
import { getParams, materialMaxBytes } from '../lib/params.mjs';
import { parseSummaryWorkbook, insertProjectGraph, resolveGroupId, raiseGroupCaps, IMPORT_MATERIALS } from './xlsx-import.mjs';
import { ensureMaterial, addVersion, replaceCurrentVersion, assertUploadShape } from './material.mjs';
import { isBatchFrozen } from './freeze-policy.mjs';
import { PROJECT_STATUS, reviewStartedByStatus, moveProject } from './states.mjs';
import { ISSUE_CODE, DECISION, titleKey } from './import-contract.mjs';
import { THRESHOLD, normText, similarity, round3, extOfName, stripExt, assignFolders, findExisting } from './package-match.mjs';
import { nextOrdinal, renumberGroup } from './group-order.mjs';
import { getBatchSchema } from './review-type.mjs';

const APP_WORDS = ['申报书', '申请书'];
const ANNEX_WORDS = ['附件'];
const SHEET_EXT = ['xlsx', 'xls', 'xlsm', 'csv'];

/**
 * 压缩包批量导入（需求 v1.3 第 11 条 / §5.2 / v1.7 §5.2 按评审阶段分流）。
 * 包结构：一张「成果信息汇总表」+ 若干申报书文件夹，文件夹命名规则为「推荐单位-第一完成人姓名」，
 * 内含「…-申报书」与「…-附件」两份材料。
 *
 * 两步式：
 *   planPackageImport   —— 只解析与匹配，绝不写库（导入前必须先给预览计划）
 *   commitPackageImport —— 按管理员的覆盖决定落库，并按评审阶段分流：
 *     · 评审未开始（届次没进入评审、该成果也没派发/没评分）：命中已有成果 = 改写结构化信息
 *       + 同名替换当前版文件，且【不记录历史版本】（material.replaceCurrentVersion），不触发重评；
 *     · 评审已开始：已有成果一行都不改，只把"库里还缺的那份材料"补挂上（decision=attach_only）；
 *     · 内容逐字节一致的文件一律不写，所以同一个包重复上传是幂等的。
 *   要留退路的换版必须回到材料页单份上传（addVersion：追加版本 + 已提交专家转需重评）。
 *
 * 无状态：commit 重新接收同一个 zip 并重新计算匹配，不保存 plan id，便于多实例/Serverless 部署。
 */

/** 命中阈值：低于此相似度一律视为未匹配，交人工判断 */

/* ================= 评审阶段：批量导入的行为分叉 =================
 *
 * 需求（v1.7 §6 第 10 条）要求批量导入按"评审是否已经开始"走两套动作：
 *   未开始 —— 同名文件可以覆盖，而且**不记录历史版本**（材料还没进过专家的手，留版本链只是噪音）；
 *   已开始 —— 只允许新增此前不存在的成果、以及给"表已导入但文件没到"的成果补挂缺失材料；
 *             已存在成果的文件一律不动，换版本必须回到材料页单份上传（那才会记版本并触发重评）。
 * 三条批量通道（表+材料合并导入、只导材料、GB 级大包作业）都读这里的同一套判定与动作，
 * 不允许各自再判一次——判法不一致时，同一个包在两个入口里会有两种结果，管理员无从预期。
 */

/**
 * 这批成果各自处于哪个阶段。届次已进入「评审中/已汇总/已归档」即整届已开始；
 * 届次还在导入期时，逐项成果再看一眼：只要派发过任务或已有任何评分记录，
 * 就说明专家可能已经看过当前这份文件，此时不记历史的覆盖会让"他看的到底是哪一版"无从追溯。
 */
export async function importStageOf(batchId, projectIds = []) {
  const b = await db.get('SELECT status FROM batch WHERE id = ?', [clean(batchId, 64)]);
  if (!b) throw badRequest('届次不存在，无法判定导入方式');
  const ids = projectIds.filter(Boolean);
  if (reviewStartedByStatus(b.status)) return { batch_status: b.status, batch_started: true, started: new Set(ids) };
  if (!ids.length) return { batch_status: b.status, batch_started: false, started: new Set() };
  const ph = ids.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT project_id FROM assign_task WHERE project_id IN (${ph})
     UNION SELECT project_id FROM review_submission WHERE project_id IN (${ph})`, [...ids, ...ids]);
  return { batch_status: b.status, batch_started: false, started: new Set(rows.map(r => r.project_id)) };
}

/**
 * 一份材料这次批量导入要做什么，四种之一：
 *   initial   库里还没有这份材料的版本 → 直接挂上
 *   unchanged 包里的文件与当前版逐字节一致 → 什么都不做
 *   replace   评审未开始 → 同名覆盖当前版，不记录历史版本（要管理员显式确认）
 *   kept      评审已开始 → 不碰已有文件，提示改走单份上传新版本
 * new_version 只在旧的进行中作业里出现（升级前建的计划），推进时仍按"追加版本"处理，
 * 不能让一次正在跑的导入因为改了口径而半途坏掉。
 */
export function materialActionOf({ hasCurrent, sameAsCurrent, reviewStarted }) {
  if (!hasCurrent) return 'initial';
  if (sameAsCurrent) return 'unchanged';
  return reviewStarted ? 'kept' : 'replace';
}

/** 这份材料要不要真的动手（补挂/覆盖都算，unchanged 与 kept 不算） */
const willWrite = action => action === 'initial' || action === 'replace' || action === 'new_version';

const KIND_NAME = Object.fromEntries(IMPORT_MATERIALS.map(m => [m.kind, m.name]));

/* ================= 压缩包结构定位（兼容 Windows 打包习惯） ================= */

const JUNK_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'ntuser.dat', 'autorun.inf']);
const JUNK_DIRS = new Set(['__macosx', '.git', '.idea', 'node_modules', '$recycle.bin']);

/** 资源叉与临时文件：._xxx、~$xxx（Word 锁文件）、.DS_Store、*.tmp */
function isJunkName(name) {
  const n = String(name || '').toLowerCase();
  if (!n || JUNK_FILES.has(n)) return true;
  if (n.startsWith('._') || n.startsWith('~$') || n.startsWith('.')) return true;
  return /\.(tmp|part|crdownload)$/.test(n);
}
const isJunkDir = name => JUNK_DIRS.has(String(name || '').toLowerCase()) || String(name || '').startsWith('.');
const depthOf = p => (p ? p.split('/').filter(Boolean).length : 0);

/** 包体已在内存里（小包、xlsx 附件等）：仍走同一套异步接口，调用点统一 await */
async function openPackage(buffer) {
  if (!buffer || !buffer.length) throw badRequest('上传内容为空，未读到压缩包');
  /* 按**文件头**判断，不看后缀：WinRAR 打的包常被改名成 .zip，反过来也有。
     .7z 仍不支持（没有可用的解压实现），提示里说清楚而不是让它落进"解析失败"。 */
  if (!isPackageBuffer(buffer)) {
    throw badRequest('上传的文件不是 zip 压缩包（本项目仅支持 .zip 材料包；RAR / 7z 请先重新压缩为 ZIP 再上传）');
  }
  let pkg;
  try { pkg = await readPackageFromBuffer(buffer); } catch (e) { throw badRequest(`压缩包解析失败：${e.message}`); }
  if (!pkg.files.length) { await pkg.close?.(); throw badRequest('压缩包是空的，没有任何文件可以导入'); }
  return pkg;
}

/**
 * 大文件导入的包体来源：分片合并后落在临时盘上的完整包。
 * 只把中央目录读进内存，条目字节按需 pread，因此 2GB 的包也不会整份进内存。
 * 返回的 api 带 close()，用完必须关（临时包文件由导入作业在收尾或取消时删除）。
 */
async function withPackage(buffer, fn) {
  const zip = await openPackage(buffer);
  try { return await fn(zip); }
  finally { try { await zip.close?.(); } catch { /* 收尾失败不改变导入结论 */ } }
}

/** 某目录下的直接子目录：同时参考显式目录条目，容忍打包软件漏写目录项 */
function childDirsOf(zip, base) {
  const prefix = base ? `${base}/` : '';
  const out = new Map();
  const push = dir => {
    if (!dir.startsWith(prefix)) return;
    const rest = dir.slice(prefix.length);
    if (!rest) return;
    const seg = rest.split('/')[0];
    if (!seg || isJunkDir(seg)) return;
    const full = `${prefix}${seg}`;
    if (!out.has(seg)) out.set(seg, full);
  };
  for (const f of zip.files) push(f.dir);
  for (const e of zip.entries) if (e.isDir) push(e.path.replace(/\/$/, ''));
  return [...out.values()];
}

/** 汇总表识别：扩展名对且名字含「汇总」；退化情况取包里唯一的表格文件 */
function findSheets(zip) {
  const all = zip.files.filter(f => SHEET_EXT.includes(extOfName(f.name)) && !isJunkName(f.name));
  const named = all.filter(f => normText(stripExt(f.name)).plain.includes('汇总'));
  return (named.length ? named : all).slice().sort((a, b) =>
    (depthOf(a.dir) - depthOf(b.dir)) || (b.name.length - a.name.length) || a.path.localeCompare(b.path));
}

/** 材料归类：附件优先；同时含两类关键词时按结尾关键词判定（"…-申报书附件"→附件，"…-附件申报书"→申报书） */
function classifyMaterial(fileName) {
  const base = normText(stripExt(fileName)).plain;
  if (!base) return null;
  const isApp = APP_WORDS.some(w => base.includes(w));
  const isAnnex = ANNEX_WORDS.some(w => base.includes(w));
  if (isApp && isAnnex) return /(申报书|申请书)$/.test(base) ? 'application' : 'annex';
  if (isAnnex) return 'annex';
  if (isApp) return 'application';
  return null;
}

/**
 * 容器目录展开：自身没有可识别的材料文件、但存在子文件夹时，用子文件夹替换它。
 * 只展开一层（不递归），避免把真正的项目文件夹误判成容器；返回展开后的清单、被展开的目录名，
 * 以及 expanded 标志——调用方必须按"有没有发生过展开"判断，不能按"数量有没有变多"判断：
 * 容器里只有一个申报书文件夹时两者数量相等，按数量判断会把容器本身当成申报书文件夹，材料整包挂不上。
 */
function expandContainers(zip, folders, ignoredSet) {
  const out = [], names = [];
  for (const p of folders) {
    const children = childDirsOf(zip, p);
    const ownMaterial = zip.files.some(f => !ignoredSet.has(f.path) && f.dir === p && classifyMaterial(f.name));
    if (!children.length || ownMaterial) { out.push(p); continue; }
    out.push(...children);
    names.push(p.split('/').pop() || p);
  }
  return { folders: [...new Set(out)], names, expanded: names.length > 0 };
}

/**
 * 定位包内容：支持外面多套一层总文件夹（按汇总表所在层下钻），忽略 __MACOSX、.DS_Store、目录条目。
 * @returns {{sheet, base, folders:string[], ignored:string[], warnings:string[]}}
 */
function locatePackage(zip) {
  const warnings = [];
  const sheets = findSheets(zip);
  if (!sheets.length) {
    throw badRequest('压缩包内没有找到成果信息汇总表（.xlsx/.xls），请确认汇总表与申报书文件夹一同打包');
  }
  const ignored = zip.files
    .filter(f => isJunkName(f.name) || f.path.split('/').some(seg => isJunkDir(seg)))
    .map(f => f.path);

  let sheet = null, base = null, folders = [];
  for (const cand of sheets) {
    const dirs = childDirsOf(zip, cand.dir);
    if (dirs.length) { sheet = cand; base = cand.dir; folders = dirs; break; }
  }
  if (!sheet) {
    sheet = sheets[0];
    base = sheet.dir;
    folders = childDirsOf(zip, base);
    if (!folders.length && base) {
      const top = childDirsOf(zip, '');
      if (top.length) {
        warnings.push(`汇总表所在目录「${base}」下没有子文件夹，已改按压缩包顶层目录查找`);
        folders = top;
      }
    }
  }
  if (base && depthOf(base) === 1 && childDirsOf(zip, '').length === 1) {
    warnings.push(`检测到压缩包外多了一层总文件夹「${base}」，已下钻一层定位汇总表与申报书文件夹`);
  }
  /* 「…/申报书文件夹/推荐单位-第一完成人/…」这种再套一层的打包方式：
     容器目录自身没有可识别材料、却有子文件夹时，展开一层再当作申报书文件夹 */
  const exp = expandContainers(zip, folders, new Set(ignored));
  if (exp.expanded) {
    folders = exp.folders;
    warnings.push(`「${exp.names.join('」「')}」为容器目录，已展开其中的申报书文件夹（现共 ${folders.length} 个）`);
  }
  if (!folders.length) warnings.push('压缩包内未找到任何申报书文件夹，本次只导入汇总表中的成果信息，两份材料需随后上传');
  if (ignored.length) warnings.push(`已忽略 ${ignored.length} 个系统/临时文件（如 __MACOSX、.DS_Store、._ 资源叉）`);

  return { sheet, base, folders, ignored, warnings };
}

/** 文件夹内的候选材料（排除 junk 与嵌套进别的申报书文件夹的情况） */
function folderFiles(zip, folderPath, ignoredSet) {
  return zip.files.filter(f => !ignoredSet.has(f.path) && (f.dir === folderPath || f.dir.startsWith(`${folderPath}/`)));
}

/**
 * 逐个文件夹清点：文件数 + 是否含申报书/附件。
 * 匹配上的与没匹配上的都要清点，否则「未找到对应项目」那一栏会显示成 0 个文件，
 * 管理员看不出到底是空文件夹还是漏建了成果。
 */
function scanFolders(zip, folders, ignoredSet) {
  for (const f of folders) {
    const files = folderFiles(zip, f.path, ignoredSet);
    f.file_count = files.length;
    for (const x of files) {
      const kind = classifyMaterial(x.name);
      if (kind === 'application') f.has_application = true;
      else if (kind === 'annex') f.has_annex = true;
    }
  }
  return folders;
}

/** 同类多份时：先浅层、再比与期望键的相似度、再比名字长度 */
function pickFile(zip, folderPath, kind, keyPlain, ignoredSet) {
  const cands = folderFiles(zip, folderPath, ignoredSet)
    .filter(f => classifyMaterial(f.name) === kind);
  if (!cands.length) return null;
  cands.sort((a, b) => {
    const d = depthOf(a.dir) - depthOf(b.dir);
    if (d) return d;
    const sa = similarity(keyPlain || '', normText(stripExt(a.name)).plain);
    const sb = similarity(keyPlain || '', normText(stripExt(b.name)).plain);
    if (sb !== sa) return sb - sa;
    return b.name.length - a.name.length || a.path.localeCompare(b.path);
  });
  const hit = cands[0];
  return { path: hit.path, name: hit.name, size: hit.size, ext: extOfName(hit.name) };
}

/* ================= 计划（只读） ================= */

/**
 * 解析 + 匹配，绝不写库。
 * @returns {{summary, rows, folders, missing_files, warnings, ignored, sheet}}
 */
export async function planPackageImport(buffer, { batchId = null, groupAck = false } = {}) {
  return withPackage(buffer, zip => formatPlan(buildPlan(buffer, { batchId, groupAck, zip })));
}

/** 计划对象的裁剪：只留界面与接口要回传的字段，内部索引结构不外泄 */
async function formatPlan(planPromise) {
  const plan = await planPromise;
  return {
    summary: plan.summary,
    rows: plan.rows.map(r => ({
      row_no: r.row_no, recommend_seq: r.recommend_seq, title: r.title,
      recommend_unit: r.recommend_unit, first_member_name: r.first_member_name, group_name: r.group_name,
      matched_folder: r.matched_folder, files: r.files, existing: r.existing,
      issues: r.issues, blocked: r.blocked, decision: r.decision,
      /* 计划阶段就给出"每份材料要做什么"，界面只负责如实显示，不自己判断 */
      review_started: r.review_started === true, material_state: r.material_state || null,
    })),
    folders: plan.folders.map(f => ({
      name: f.name, path: f.path, matched: f.matched, matched_seq: f.matched_seq, matched_title: f.matched_title,
      similarity: f.similarity, unmatched_reason: f.unmatched_reason,
      has_application: f.has_application, has_annex: f.has_annex, file_count: f.file_count,
    })),
    missing_files: plan.missing_files,
    sheet: plan.sheet,
    warnings: plan.warnings,
    ignored: plan.ignored.slice(0, 40),
  };
}

/** 汇总表＋申报书/附件包只服务成果奖 legacy；三条批量通道必须在任何写入前共用这道闸。 */
export async function assertLegacyAwardMaterialsImport(batchId) {
  const schema = await getBatchSchema(batchId);
  if (schema.workflow_mode !== 'legacy' || schema.review_type_code !== 'teaching_award') {
    throw badRequest('当前评审类型不使用成果奖 legacy「汇总表＋申报书/附件」合并包，请使用「按配置模板导入」导入对象，并在对象详情页按材料要求上传文件');
  }
  return schema;
}

async function buildPlan(buffer, { batchId, groupAck = false, zip: provided = null } = {}) {
  if (!batchId) throw badRequest('缺少届次，无法解析材料包');
  await assertLegacyAwardMaterialsImport(batchId);
  /* 传入句柄时由调用方负责 close()（withPackage / 导入作业都是这么做的）；
     没传才在这里自己开——自己开的调用点必须记得关。 */
  const zip = provided || await openPackage(buffer);
  const located = locatePackage(zip);
  const ignoredSet = new Set(located.ignored);
  const warnings = [...located.warnings];

  // 单表解析复用现有导入服务：校验口径一致，且 parseSummaryWorkbook 本身不写库
  const parsed = await parseSummaryWorkbook(await zip.read(located.sheet.path), { batchId, groupAck });
  if (!parsed.rows.length) throw badRequest('汇总表没有数据行，请检查表头是否与导入模板一致');
  if (parsed.warnings?.length) warnings.push(...parsed.warnings);

  const folders = located.folders.map(p => {
    const raw = p.split('/').filter(Boolean).pop() || p;
    const n = normText(raw);
    return {
      // name 用压缩包里的原始文件夹名（便于管理员核对），norm/plain/nosuffix 只用于匹配
      path: p, name: raw, norm: n.dash, plain: n.plain, nosuffix: n.nosuffix, dash: n.dash,
      matched: false, matched_seq: null, matched_title: null, similarity: null, unmatched_reason: null,
      has_application: false, has_annex: false, file_count: 0,
    };
  });

  const rows = parsed.rows.map(pr => {
    const d = pr.data;
    /* 挂接键只用推荐单位本体：补充填空列不入库，也没有单位会把自己填进那一列 */
    const unitN = normText(d.recommend_unit || '');
    const memberName = d.first_member_name || (d.members_text ? d.members_text.split('、')[0] : '');
    const nameN = normText(memberName);
    const keyPlain = normText(`${unitN.plain}-${nameN.plain}`);
    return {
      row_no: pr.row_no,
      recommend_seq: d.recommend_seq,
      title: d.title,
      recommend_unit: d.recommend_unit || '',
      first_member_name: memberName,
      group_name: d.group_name || '',
      key: { plain: keyPlain.plain, nosuffix: keyPlain.nosuffix, dash: keyPlain.dash, unitPlain: unitN.plain, namePlain: nameN.plain, seq: String(d.recommend_seq ?? '') },
      titlePlain: titleKey(d.title),
      _row: pr,
      matched_folder: null,
      files: { application: null, annex: null },
      existing: null,
      issues: [],
      match: null,
      cands: null,
      unmatched_reason: null,
      blocked: false,
      decision: DECISION.CREATE,
    };
  });

  const owner = assignFolders(rows, folders);
  for (const r of rows) {
    if (r.match) {
      const f = r.match.folder;
      r.matched_folder = { name: f.name, path: f.path, similarity: round3(r.match.score), how: r.match.how };
      f.matched = true;
      f.matched_seq = r.recommend_seq;
      f.matched_title = r.title;
      f.similarity = round3(r.match.score);
      f.unmatched_reason = null;
    } else {
      r.issues.push({ field: 'matched_folder', reason: r.unmatched_reason || '未能匹配到申报书文件夹', value: '' });
    }
  }
  for (const f of folders) {
    if (f.matched) continue;
    f.unmatched_reason = f.unmatched_reason || '未匹配到汇总表中的任何成果（文件夹应按「推荐单位-第一完成人姓名」命名）';
  }

  // 库内已有成果
  const projects = (await db.all(
    'SELECT id, recommend_seq, title, recommend_unit, first_member_name, status FROM project WHERE batch_id = ?', [batchId],
  )).map(p => ({ ...p, unitPlain: normText(p.recommend_unit).plain, namePlain: normText(p.first_member_name).plain }));
  for (const r of rows) {
    const ex = findExisting(r, projects);
    if (!ex) continue;
    if (ex.ambiguous) {
      r.issues.push({ field: 'recommend_seq', blocking: true, value: r.recommend_seq ?? '',
        reason: `${ex.how}；为避免材料挂错，请把该行成果名称改成与库中逐字一致，或先调整推荐序号后再导` });
      continue;
    }
    r.existing = {
      project_id: ex.project.id, recommend_seq: ex.project.recommend_seq, title: ex.project.title,
      how: ex.how, status: ex.project.status,
    };
    if (['summarized', 'locked'].includes(ex.project.status)) {
      /* blocking：必须真正拦住本行，否则预览提示了「禁止覆盖」而 commit 仍会改写已汇总成果 */
      r.issues.push({ field: 'existing', reason: `库中同名成果已「${PROJECT_STATUS[ex.project.status] || ex.project.status}」，禁止覆盖`, value: ex.project.title, blocking: true });
    }
  }

  /* 单表校验的「同一成果已存在」：若指的就是本次要覆盖的那条，则不是问题。
     判据用 xlsx-import 打的稳定标记 code=same_project + 名称一致，不按 field 名匹配——
     序号留空时那条问题的 field 是 title，按 field=recommend_seq 匹配会把空号成果永久挡在覆盖流程外。 */
  for (const r of rows) {
    const keep = [];
    for (const it of (r._row.issues || [])) {
      const sameProjectDup = it.code === ISSUE_CODE.SAME_PROJECT && r.existing
        && normText(r.existing.title).plain === normText(r.title).plain;
      if (sameProjectDup) continue;
      keep.push({ field: it.field, reason: it.reason, value: it.value ?? '' });
    }
    r.issues = [...keep, ...r.issues];
    r.blocked = keep.length > 0 || r.issues.some(it => it.blocking);
    r.decision = r.blocked ? DECISION.BLOCKED : (r.existing ? DECISION.OVERWRITE_PENDING : DECISION.CREATE);
  }

  // 文件夹内的两份材料（先给所有文件夹清点文件数与种类，未匹配的也要如实展示）
  scanFolders(zip, folders, ignoredSet);
  for (const f of folders) {
    if (!f.matched && f.file_count) f.unmatched_reason += `；其内 ${f.file_count} 个文件本次忽略`;
  }
  const missingFiles = [];
  for (const r of rows) {
    r.no_material = false;            // 该行导入后是否会留下"没有可评审 PDF"的成果
    if (!r.matched_folder) { r.no_material = true; continue; }
    const f = folders.find(x => x.path === r.matched_folder.path);
    const files = folderFiles(zip, f.path, ignoredSet);
    f.file_count = files.length;
    for (const kind of ['application', 'annex']) {
      const picked = pickFile(zip, f.path, kind, r.key.plain, ignoredSet);
      r.files[kind] = picked;
      if (!picked) {
        r.no_material = true;
        r.issues.push({ field: kind, reason: `匹配到的文件夹「${f.name}」内缺少${KIND_NAME[kind]}文件`, value: '', missing_material: true });
        missingFiles.push({
          row_no: r.row_no, recommend_seq: r.recommend_seq, title: r.title,
          folder: f.name, folder_path: f.path, kind, kind_name: KIND_NAME[kind],
        });
        continue;
      }
      if (kind === 'application') f.has_application = true;
      else f.has_annex = true;
    }
  }

  /* 每份材料"这次要做什么"：与「只导材料」通道同一套判定（评审前可同名覆盖且不记历史版本，
     评审已开始则已存在的文件一律不碰，只补挂缺失的那份）。计划与执行都读这一份，不会两处口径打架。 */
  const stage = await importStageOf(batchId, rows.filter(r => r.existing).map(r => r.existing.project_id));
  const existingIds = [...new Set(rows.filter(r => r.existing).map(r => r.existing.project_id))];
  const curRows = existingIds.length
    ? await db.all(
      `SELECT v.project_id, m.kind, v.sha256, v.ver_no FROM material_version v JOIN material m ON m.id = v.material_id
       WHERE v.is_current = 1 AND v.project_id IN (${existingIds.map(() => '?').join(',')})`, existingIds)
    : [];
  const curMap = new Map(curRows.map(v => [`${v.project_id}|${v.kind}`, v]));
  for (const r of rows) {
    const pid = r.existing ? r.existing.project_id : null;
    r.review_started = !!pid && stage.started.has(pid);
    /* 评审已开始的行不再改结构化信息：只把"这个成果还缺的那份材料"挂上去 */
    if (r.existing && !r.blocked && r.review_started) r.decision = DECISION.ATTACH_ONLY;
    const state = {};
    for (const kind of ['application', 'annex']) {
      const picked = r.files[kind];
      if (!picked) { state[kind] = { action: 'pending', current_ver: curMap.get(`${pid}|${kind}`)?.ver_no ?? null }; continue; }
      const cur = pid ? curMap.get(`${pid}|${kind}`) : null;
      let sha = null;
      try { sha = await digestAsync(await zip.read(picked.path)); } catch { sha = null; }
      state[kind] = {
        action: materialActionOf({ hasCurrent: !!cur, sameAsCurrent: !!(sha && cur && cur.sha256 === sha), reviewStarted: r.review_started }),
        current_ver: cur?.ver_no ?? null, size: picked.size ?? null,
      };
    }
    r.material_state = state;
  }
  const slotActs = kind => rows.flatMap(r => (r.material_state ? Object.values(r.material_state) : []))
    .filter(s => s.action === kind);

  const summary = {
    sheet_found: true,
    sheet_name: located.sheet.name,
    sheet_path: located.sheet.path,
    base_dir: located.base,
    rows_total: rows.length,
    folders_total: folders.length,
    will_create: rows.filter(r => !r.existing && !r.blocked).length,
    will_overwrite: rows.filter(r => r.existing && !r.blocked && !r.review_started).length,
    /* 评审已开始、库中已有该成果：本行只允许"补挂缺失材料"，结构化信息与已有文件都不动 */
    will_supplement: rows.filter(r => r.decision === DECISION.ATTACH_ONLY).length,
    unmatched_folders: folders.filter(f => !f.matched).length,
    unmatched_rows: rows.filter(r => !r.matched_folder).length,
    missing_files: missingFiles.length,
    blocked_rows: rows.filter(r => r.blocked).length,
    /* 组名近似＝整包不执行：只跳过有问题的那几行，剩下的行照样建组，
       一个组还是被拆成两半，而且拆完就回不去了。与「导汇总表」同一口径。 */
    group_blocked: !!parsed.blocked,
    block_reason: parsed.block_reason || null,
    needs_group_ack: !!parsed.needs_group_ack,
    near_groups: parsed.near_groups || [],
    /* 同名覆盖（不记历史版本）与"评审已开始所以不碰"的材料份数，界面要分开说 */
    will_replace: slotActs('replace').length,
    will_keep: slotActs('kept').length,
    review_started: stage.started.size > 0,
    batch_status: stage.batch_status,
    /* 同「只导材料」通道：预览只读，但把汇总锁定状态带出去，界面才不会让人点了正式导入才撞 409 */
    frozen: await isBatchFrozen(batchId),
    /* 导入后会留下"没有可评审 PDF"的成果行数（没匹配到文件夹 + 匹配到但缺文件）。
       这类行不阻断导入（允许先建成果、后补材料），但必须让管理员显式表态，
       否则"包没配对好"会被静默通过，管理员以为材料已经入库。 */
    needs_material_ack: rows.filter(r => r.no_material && !r.blocked).length,
    threshold: THRESHOLD,
  };

  return {
    summary, rows, folders, missing_files: missingFiles,
    warnings: [...new Set(warnings)],
    ignored: located.ignored,
    sheet: { path: located.sheet.path, name: located.sheet.name, size: located.sheet.size },
    _owner: owner,
  };
}

/* ================= 执行导入 ================= */

export function normalizeOverwrite(overwrite) {
  if (overwrite === 'all') return { mode: 'all', ids: new Set() };
  if (overwrite === 'none' || overwrite === undefined || overwrite === null || overwrite === '') return { mode: 'none', ids: new Set() };
  const list = (Array.isArray(overwrite) ? overwrite : String(overwrite).split(',')).map(s => clean(s, 64)).filter(Boolean);
  return { mode: 'ids', ids: new Set(list) };
}
export const shouldOverwrite = (dec, projectId) => dec.mode === 'all' || (dec.mode === 'ids' && dec.ids.has(projectId));

/** 覆盖只更新结构化信息：不改状态、不删分组关系与推荐意见，历史材料版本一律保留。
 *  列集合与「成果的基本信息」一致，另加两项功能性列（推荐单位、成果参与单位）。 */
const OVERWRITE_COLS = ['recommend_seq', 'title', 'category_code', 'members_text', 'first_member_name',
  'recommend_unit', 'member_units', 'practice_years', 'is_reform_outcome'];
const MEMBER_COLS = ['name', 'staff_no', 'gender', 'last_edu', 'prof_title', 'gov_duty', 'specialty',
  'work_unit', 'contribution'];
const UNIT_COLS = ['name', 'competent_dept', 'contact', 'phone', 'fax', 'zip', 'address', 'email', 'contribution'];

/**
 * 按 ordinal 合并子表，而不是"先整表删除再按导入内容重建"。
 * 汇总表只带完成人的姓名/工号等少数列，删除重建会把 last_edu、gov_duty、specialty、
 * contribution 等界面无法补录的字段清成空值，属于不可逆的数据丢失。规则：导入给了非空值才覆盖，
 * 否则保留库中原值；只有汇总表明确写出更少的人数时，才删掉超出该人数的多余行。
 * （出生年月、手机、邮箱、住址、奖惩曾在这份列清单里，随库中列一并撤下——见 db/index.mjs 的 DROP_COLUMNS。）
 */
async function mergeChildren(t, { table, projectId, rows, cols, total }) {
  const old = await t.all(`SELECT * FROM ${table} WHERE project_id = ? ORDER BY ordinal`, [projectId]);
  const byOrd = new Map(old.map(r => [Number(r.ordinal), r]));
  const kept = new Set();
  for (const r of rows) {
    const ord = Number(r.ordinal);
    kept.add(ord);
    const prev = byOrd.get(ord);
    if (prev) {
      const merged = cols.map(c => {
        const nv = r[c];
        return (nv === null || nv === undefined || nv === '') ? prev[c] : nv;
      });
      await t.run(`UPDATE ${table} SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`, [...merged, prev.id]);
    } else {
      await t.run(`INSERT INTO ${table} (id, project_id, ordinal, ${cols.join(', ')}) VALUES (?,?${cols.map(() => ',?').join('')})`,
        [newId(), projectId, ord, ...cols.map(c => r[c] ?? '')]);
    }
  }
  if (Number.isFinite(total)) {
    for (const r of old) {
      if (!kept.has(Number(r.ordinal)) && Number(r.ordinal) > total) {
        await t.run(`DELETE FROM ${table} WHERE id = ?`, [r.id]);
      }
    }
  }
  return { kept: kept.size, existed: byOrd.size };
}

/**
 * 覆盖导入：基本信息按 OVERWRITE_COLS 整行覆盖，完成人/完成单位按新的导入结果重建。
 * 原先还有「章节合并」（mergeSections，四章节正文保留旧值）——正文已不再入库，一起删掉了。
 */
async function overwriteProjectGraph(t, projectId, row, params, opt = {}) {
  const d = row.data;
  const ts = nowStr();
  const proj = await t.get('SELECT * FROM project WHERE id = ?', [projectId]);
  if (!proj) throw badRequest('要覆盖的成果已不存在，请重新解析预览');
  await t.run(`UPDATE project SET ${OVERWRITE_COLS.map(c => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    [...OVERWRITE_COLS.map(c => d[c]), ts, projectId]);

  await mergeChildren(t, { table: 'project_member', projectId, rows: row._members, cols: MEMBER_COLS, total: row._members.length });
  await mergeChildren(t, { table: 'project_unit', projectId, rows: row._units, cols: UNIT_COLS, total: row._units.length });
  // 推荐单位意见（project_note）不再入库：这一节在申报书 PDF 里读，过去只是被建出一排空占位行

  // 填了评审组才调整归组；没填则保持原有分组关系不动
  const gname = clean(d.group_name, 100);
  if (gname) {
    const gid = await resolveGroupId(t, proj.batch_id, gname, params, opt);
    const link = await t.get('SELECT id, group_id FROM project_group_link WHERE project_id = ?', [projectId]);
    if (link) {
      /* 换了组就排到新组末尾，并把旧组重新收成 1..N（组内序号是组内的位置，不是成果属性） */
      if (link.group_id !== gid) {
        await t.run('UPDATE project_group_link SET group_id = ?, ordinal = ?, moved_from = ?, moved_at = ? WHERE project_id = ?',
          [gid, await nextOrdinal(t, gid), link.group_id, nowStr(), projectId]);
        await renumberGroup(t, link.group_id);
      }
    } else {
      await t.run('INSERT INTO project_group_link (id, project_id, group_id, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,NULL,?)',
        [newId(), projectId, gid, await nextOrdinal(t, gid), ts, `${projectId}:legacy`]);
    }
    /* 与另外两条归组通道同口径：已存在的成果被归组后，状态必须从 imported 推进到 grouped；
       否则分组页/看板把它算成未分组，而再次归组又会被"已在该组"跳过。 */
    if (proj.status === 'imported') {
      await moveProject(t, proj, 'grouped', { label: `成果「${proj.title}」`, reason: '导入覆盖时归组' });
    }
    row._group_id = gid;          // 与 insertProjectGraph 同口径：收尾时按实际条数抬本组上限
  }
  return projectId;
}

/** 材料格式与大小上限取届次参数（addVersion 内置校验） */
export async function batchSizeCheckOf(batchId) {
  const p = await getParams(batchId).catch(() => ({}));
  return {
    allowed: String(p.material_allowed_ext || config.storage.allowed.join(',')).split(',')
      .map(s => s.trim().toLowerCase()).filter(Boolean),
    maxBytes: materialMaxBytes(p),
  };
}

/**
 * 行级失败的补偿：项目图在前面的事务里已经提交、材料却在事务外逐个写，
 * 材料中途失败会留下"有项目、材料只挂了一半"。新建的项目图可以整行删掉重来；
 * 覆盖既有成果时原结构化信息没有留快照，无法安全还原，只能点名让管理员核对。
 * 对象存储里的文件是 addVersion 写的，删除时同样不进事务。
 */
async function rollbackCreatedProject(projectId, materials) {
  await db.tx(async t => {
    for (const m of materials) if (m.version_id) await t.run('DELETE FROM material_version WHERE id = ?', [m.version_id]);
    await t.run('DELETE FROM project_member WHERE project_id = ?', [projectId]);
    await t.run('DELETE FROM project_unit WHERE project_id = ?', [projectId]);
    await t.run('DELETE FROM project_group_link WHERE project_id = ?', [projectId]);
    await t.run('DELETE FROM project WHERE id = ?', [projectId]);
  });
  const storage = await getStorage().catch(() => null);
  if (storage) for (const m of materials) if (m.key) await storage.remove(m.key).catch(() => {});
}

/**
 * 执行导入。overwrite：'all' 覆盖全部命中项 | 'none' 跳过全部命中项 | project_id 数组或逗号分隔串逐条覆盖。
 * 命中已存在成果而未选择覆盖的一律不写（需求 §8「导入需确认」）。
 */
export async function commitPackageImport(buffer, opts = {}) {
  return withPackage(buffer, zip => commitPackageImportWithZip(zip, buffer, opts));
}

async function commitPackageImportWithZip(zip, buffer, { batchId, actorId = null, overwrite = 'none', allowMissingMaterials = false, groupAck = false } = {}) {
  if (!batchId) throw badRequest('缺少届次，无法导入材料包');
  if (await isBatchFrozen(batchId)) throw conflict('本届次评审汇总已锁定，停止成果与材料导入；确需调整请先在汇总页解锁重算');
  /* 计划与写入复用同一个包句柄：RAR 是"解压到临时目录"的，开两次就等于解压两遍、
     临时目录翻倍，而且两次读到的内容理论上还可能不一致。 */
  const plan = await buildPlan(buffer, { batchId, groupAck, zip });
  if (plan.summary.group_blocked) {
    throw badRequest(plan.summary.block_reason || '导入未执行：评审组名存在需要修正的问题',
      { blocked: true, needs_group_ack: true, near_groups: plan.summary.near_groups });
  }
  const needAck = plan.summary.needs_material_ack || 0;
  if (needAck > 0 && allowMissingMaterials !== true) {
    throw badRequest(`包内有 ${needAck} 行成果没有匹配到材料文件夹或缺少申报书/附件，导入后这些成果将没有可评审的 PDF。`
      + `请补齐压缩包，或勾选"仍要导入缺材料的成果"后再执行`, { needs_material_ack: needAck });
  }
  const dec = normalizeOverwrite(overwrite);
  let params = null;
  try { params = await getParams(batchId); } catch { params = null; }
  const sizeCheck = await batchSizeCheckOf(batchId);

  /* 先逐行预检真正要写入的材料，再改任何成果图。文件损坏/签名不符/超限是静态失败，
     不能等成果信息覆盖后才暴露；预检只读取当前行两份材料，不把整包材料常驻内存。 */
  for (const r of plan.rows) {
    if (r.blocked) continue;
    const attachOnly = r.decision === DECISION.ATTACH_ONLY;
    for (const m of IMPORT_MATERIALS) {
      const picked = r.files[m.kind];
      const slot = (r.material_state || {})[m.kind] || {};
      if (!picked || slot.action === 'kept' || slot.action === 'unchanged') continue;
      if (attachOnly && slot.action !== 'initial') continue;
      const buf = await zip.read(picked.path);
      if (!buf || !buf.length) throw badRequest(`压缩包内材料为空：${picked.name}`);
      assertUploadShape({ ext: extOfName(picked.name), fileName: picked.name, buffer: buf, batchSizeCheck: sizeCheck });
    }
  }

  const outRows = [];
  let created = 0, overwritten = 0, skipped = 0, failed = 0, versions = 0, recheckTotal = 0;
  let replacedFiles = 0, keptFiles = 0, supplemented = 0;
  const touchedGroups = new Set();
  const manualCheckIds = [];          // 图无法安全回退、需人工核对的 project_id

  for (const r of plan.rows) {
    const base = {
      row_no: r.row_no, recommend_seq: r.recommend_seq, title: r.title,
      folder: r.matched_folder ? r.matched_folder.name : null,
      similarity: r.matched_folder ? r.matched_folder.similarity : null,
      project_id: r.existing ? r.existing.project_id : null,
      materials: [], issues: r.issues, reason: '',
    };

    if (r.blocked) {
      skipped += 1;
      outRows.push({ ...base, action: 'skipped', reason: `${r.issues.some(x => x.blocking) ? '禁止写入：' : '汇总表数据有问题：'}${r.issues.map(x => x.reason).join('；')}` });
      continue;
    }
    /* 评审已开始时命中的已有成果：不走"覆盖三选"，本行只允许把缺的那份材料补挂上 */
    const attachOnly = r.decision === DECISION.ATTACH_ONLY;
    if (r.existing && !attachOnly && !shouldOverwrite(dec, r.existing.project_id)) {
      skipped += 1;
      outRows.push({ ...base, action: 'skipped', reason: `库中已存在成果「${r.existing.title}」（${r.existing.how}），未选择覆盖，已跳过` });
      continue;
    }

    const isOverwrite = !!r.existing && !attachOnly;
    let graphWritten = false;          // 项目图是否已经提交（失败时要补偿的是这一步之后的内容）
    const rowMaterials = [];           // 本行 addVersion 写入的版本，补偿时连同对象一起收掉
    try {
      let projectId = r.existing ? r.existing.project_id : null;
      if (attachOnly) {
        /* 一行都不改结构化信息：这里若走 overwriteProjectGraph，等于绕过"评审中不改动已有成果"这条线 */
        base.project_id = projectId;
      } else {
        projectId = isOverwrite
          ? await db.tx(t => overwriteProjectGraph(t, r.existing.project_id, r._row, params, { allowNear: groupAck }))
          : await db.tx(t => insertProjectGraph(t, batchId, r._row, params, { allowNear: groupAck }));
        graphWritten = true;
        base.project_id = projectId;
        if (r._row?._group_id) touchedGroups.add(r._row._group_id);
        if (isOverwrite) overwritten += 1; else created += 1;
      }

      // 材料版本在事务外写，由 addVersion 内部事务管理
      for (const m of IMPORT_MATERIALS) {
        const mat = await ensureMaterial({ projectId, batchId, kind: m.kind, name: m.name, sort: m.sort });
        const picked = r.files[m.kind];
        const slot = (r.material_state || {})[m.kind] || {};
        if (!picked) {
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, ver_no: null, status: 'pending', reason: '文件夹内未找到该材料，待补传' });
          continue;
        }
        /* 评审已开始：这份材料库里已经有了，批量导入不碰它——换版本必须回到材料页单份上传，
           那才会追加历史版本并把已提交的专家置为需重评。 */
        if (slot.action === 'kept') {
          keptFiles += 1;
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, ver_no: slot.current_ver ?? null,
            status: 'kept', reason: '评审已开始，已有文件不改动；如需更换请单份上传新版本' });
          continue;
        }
        if (slot.action === 'unchanged') {
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, ver_no: slot.current_ver ?? null,
            status: 'unchanged', reason: '内容与当前版一致，未改动' });
          continue;
        }
        /* 只补挂缺失材料的行：库里已有这份材料的，一律不碰（kept/unchanged 已在上面处理掉，
           这里再挡一道，防止计划与写入之间状态变了）。缺的那份走下面的正常挂接。 */
        if (attachOnly && slot.action !== 'initial') {
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, ver_no: slot.current_ver ?? null,
            status: 'kept', reason: '评审已开始，该成果已有此材料文件，批量导入不改动' });
          keptFiles += 1;
          continue;
        }
        let buf = null;
        /* N-3：读不出内容必须算失败行，不能再静默 continue——原先该份材料标 failed 后
           计数不增、整批照常 200，成果带着缺材料入库，管理员从结果上完全看不出来。
           抛错走下方统一的 catch：failed 计数、行级补偿、整批非 2xx 一条不落。 */
        try { buf = await zip.read(picked.path); } catch (e) { throw new Error(`读取压缩包内文件失败：${picked.name}（${e.message}）`); }
        if (!buf || !buf.length) throw new Error(`读取压缩包内文件失败（内容为空）：${picked.name}`);
        /* 评审未开始的覆盖：同名替换当前版且不记历史版本（管理员已在本步选择"覆盖"，
           这一步与结构化信息覆盖是同一个决定，不再二次确认，但预览里必须逐份列清是哪几份）。 */
        if (slot.action === 'replace') {
          const v = await replaceCurrentVersion({
            projectId, materialId: mat.id, kind: m.kind, name: m.name, buffer: buf, fileName: picked.name, actorId,
            note: `压缩包导入覆盖（评审未开始，不记录历史版本）：来源文件夹「${r.matched_folder.name}」`, batchSizeCheck: sizeCheck,
          });
          replacedFiles += 1;
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, version_id: v.version_id, ver_no: v.ver_no,
            file: picked.name, size: v.size, status: 'replaced', reason: '同名文件已覆盖，未记录历史版本' });
          continue;
        }
        const v = await addVersion({
          projectId, materialId: mat.id, kind: m.kind, name: m.name, buffer: buf, fileName: picked.name,
          changeType: isOverwrite ? 'substantive' : 'initial',
          note: isOverwrite
            ? `压缩包导入覆盖：来源文件夹「${r.matched_folder.name}」`
            : `压缩包批量导入：来源文件夹「${r.matched_folder.name}」`,
          actorId, batchSizeCheck: sizeCheck,
        });
        const rc = (v.recheck && v.recheck.count) || 0;
        versions += 1;
        recheckTotal += rc;
        rowMaterials.push({ material_id: mat.id, version_id: v.version_id, key: v.storage_key });
        base.materials.push({
          kind: m.kind, name: m.name, material_id: mat.id, version_id: v.version_id, ver_no: v.ver_no,
          change_type: v.change_type, file: picked.name, size: v.size, status: 'ok', recheck: rc,
        });
      }

      const recheckRow = base.materials.reduce((n, m) => n + (m.recheck || 0), 0);
      const pending = base.materials.filter(m => m.status === 'pending').map(m => m.name);
      const rep = base.materials.filter(m => m.status === 'replaced').length;
      const keptOn = base.materials.filter(m => m.status === 'kept').length;
      const parts = [];
      if (isOverwrite) parts.push('已覆盖库中成果信息');
      if (rep) parts.push(`${rep} 份同名文件已覆盖（不记历史版本）`);
      if (recheckRow) parts.push(`触发 ${recheckRow} 位专家重评`);
      if (keptOn) parts.push(`${keptOn} 份已有文件未改动（评审已开始）`);
      if (pending.length) parts.push(`待补传 ${pending.join('、')}`);
      if (attachOnly) {
        const wrote = base.materials.filter(m => m.status === 'ok' || m.status === 'replaced').length;
        if (wrote) supplemented += 1;
        base.reason = wrote ? `仅补挂缺失材料：${wrote} 份已挂接；已有文件与成果信息均未改动`
          : '未补挂任何材料：该成果两份材料都已在库中（评审已开始，已有文件不改动）';
        outRows.push({ ...base, action: 'supplemented' });
      } else {
        base.reason = parts.join('；') || (isOverwrite ? '已覆盖库中成果' : '已新增成果并挂接材料版本');
        outRows.push({ ...base, action: isOverwrite ? 'overwritten' : 'created' });
      }
    } catch (e) {
      failed += 1;
      /* 图已提交、材料半途失败：新建图整行补偿；覆盖的既有图无法安全还原，点名人工核对 */
      let compensation = '';
      if (graphWritten && projectId) {
        if (!isOverwrite) {
          try { await rollbackCreatedProject(projectId, rowMaterials); compensation = '；新建成果图已补偿回退'; }
          catch (rb) { manualCheckIds.push(projectId); compensation = `；补偿回退失败需人工核对：${rb.message}`; }
        } else {
          manualCheckIds.push(projectId);
          compensation = '；已覆盖的成果图无法自动还原，需人工核对';
        }
      }
      outRows.push({
        ...base, action: 'failed', reason: `写入失败：${e.message}${compensation}`, manual_check: manualCheckIds.includes(projectId),
        issues: [...r.issues, { field: '_write', reason: e.message, value: '' }],
      });
    }
  }

  /* 与汇总表导入同一条口径：本组成果数超过上限就按实际条数抬上去（只抬不降、不动下限） */
  const groupsAdjusted = await raiseGroupCaps(touchedGroups);

  const result = {
    created, overwritten, skipped, failed, versions, recheck: recheckTotal,
    replaced: replacedFiles, kept: keptFiles, supplemented,
    groups_adjusted: groupsAdjusted,
    rows: outRows,
    summary: plan.summary,
    /* 有失败行就不是"导入完成"：整批失败信号 + 需人工核对的 project_id 一起下发 */
    batch_failed: failed > 0, manual_check_project_ids: [...new Set(manualCheckIds)],
    stats: {
      batch_id: batchId, total_rows: plan.rows.length, folders_total: plan.folders.length,
      overwrite_mode: dec.mode, overwrite_ids: [...dec.ids],
      versions_added: versions, replaced_in_place: replacedFiles, kept_untouched: keptFiles,
      supplemented_rows: supplemented, recheck_tasks: recheckTotal,
      unmatched_folders: plan.summary.unmatched_folders, missing_files: plan.summary.missing_files,
    },
    missing_files: plan.missing_files,
    warnings: plan.warnings,
  };
  if (failed) {
    /* 不让 HTTP 200 掩盖"项目已建、材料半途"：抛冲突由路由转成非 2xx，明细随 extra 给管理员 */
    throw conflict(`材料包导入未全部成功：${failed} 行写入失败。需人工核对的项目：${result.manual_check_project_ids.join('、') || '无（失败行已补偿回退）'}`,
      { code: 'PACKAGE_IMPORT_PARTIAL', failed, manual_check_project_ids: result.manual_check_project_ids, result });
  }
  return result;
}

/* ================= 只导材料（需求 §5.2 分步导入） =================
 * 材料到齐时间不一，允许在汇总表已导入之后、分多次、每次只带部分材料地上传压缩包。
 * 包内不需要汇总表：申报书文件夹直接与本届次已有的成果项目按同一套模糊匹配规则对应。
 * 两类问题分开报：
 *   1) 材料找不到项目（unmatched_folders）——必须显式提示，供管理员补录；
 *   2) 项目找不到材料（projects_without_material）——允许，稍后再分批补传。
 * 内容未变（sha256 与该材料当前版一致）的文件不产生新版本，也不触发重评，
 * 因此同一个包重复上传是幂等的。
 */
function locateFoldersOnly(zip) {
  const warnings = [];
  const ignored = zip.files
    .filter(f => isJunkName(f.name) || f.path.split('/').some(seg => isJunkDir(seg)))
    .map(f => f.path);
  let folders = childDirsOf(zip, '');
  const sheets = findSheets(zip);
  if (sheets.length) {
    /* 包里带了汇总表：只取它所在目录下的子文件夹，避免把表当成目录扫进来 */
    const withDirs = sheets.map(s => ({ s, dirs: childDirsOf(zip, s.dir) })).find(x => x.dirs.length);
    if (withDirs) folders = withDirs.dirs;
  }
  const exp = expandContainers(zip, folders, new Set(ignored));
  if (exp.expanded) {
    folders = exp.folders;
    warnings.push(`「${exp.names.join('」「')}」为容器目录，已展开其中的申报书文件夹（现共 ${folders.length} 个）`);
  }
  if (!folders.length) throw badRequest('压缩包内没有找到任何申报书文件夹（应按「推荐单位-第一完成人姓名」建文件夹）');
  if (ignored.length) warnings.push(`已忽略 ${ignored.length} 个系统/临时文件（如 __MACOSX、.DS_Store、._ 资源叉）`);
  return { folders, ignored, warnings, sheet_found: sheets.length > 0 };
}

async function buildMaterialsPlan(buffer, { batchId, zip: provided = null } = {}) {
  if (!batchId) throw badRequest('请先选择届次');
  await assertLegacyAwardMaterialsImport(batchId);
  /* 允许传入"已打开的包句柄"：大文件导入作业按分片合并后的对象打开一次、分批复用，
     不必每批都把整包读进内存（zip.read 是按需取条目字节）。
     约定：**谁开的谁关**。传进来的句柄由调用方管（withPackage / import-job 的 finally），
     自己开的那一份由最近的 withPackage 收——所以现在每个对外入口都过 withPackage。 */
  const zip = provided || await openPackage(buffer);
  const located = locateFoldersOnly(zip);
  const ignoredSet = new Set(located.ignored);
  const warnings = [...located.warnings];
  if (located.sheet_found) warnings.push('压缩包内带有成果信息汇总表，本次只按已有的成果项目挂接材料，不重复导入项目信息');

  const projects = await db.all(
    `SELECT id, recommend_seq, title, recommend_unit, first_member_name, status
     FROM project WHERE batch_id = ? ORDER BY recommend_seq, id`, [batchId]);
  if (!projects.length) throw badRequest('本届次还没有成果项目，请先导入成果信息汇总表再上传材料');

  /* 各材料当前版的指纹：内容一致就不必再建一个版本 */
  const current = await db.all(
    `SELECT v.project_id, m.kind, v.sha256, v.ver_no, v.size_bytes
     FROM material_version v JOIN material m ON m.id = v.material_id
     WHERE v.is_current = 1 AND v.project_id IN (${projects.map(() => '?').join(',')})`,
    projects.map(p => p.id));
  const curMap = new Map(current.map(v => [`${v.project_id}|${v.kind}`, v]));

  const folders = located.folders.map(p => {
    const raw = p.split('/').filter(Boolean).pop() || p;
    const n = normText(raw);
    return {
      path: p, name: raw, norm: n.dash, plain: n.plain, nosuffix: n.nosuffix, dash: n.dash,
      matched: false, matched_seq: null, matched_title: null, matched_project_id: null,
      similarity: null, unmatched_reason: null, has_application: false, has_annex: false, file_count: 0,
    };
  });

  const rows = projects.map((p, i) => {
    const unitN = normText(p.recommend_unit || '');
    const nameN = normText(p.first_member_name || '');
    const keyPlain = normText(`${unitN.plain}-${nameN.plain}`);
    return {
      row_no: i + 1, project_id: p.id, recommend_seq: p.recommend_seq, title: p.title, status: p.status,
      first_member_name: p.first_member_name || '', recommend_unit: p.recommend_unit || '',
      key: { plain: keyPlain.plain, nosuffix: keyPlain.nosuffix, dash: keyPlain.dash, unitPlain: unitN.plain, namePlain: nameN.plain, seq: String(p.recommend_seq ?? '') },
      titlePlain: normText(p.title).plain,
      matched_folder: null, files: { application: null, annex: null },
      materials: IMPORT_MATERIALS.map(m => ({
        kind: m.kind, name: m.name,
        current_ver: curMap.get(`${p.id}|${m.kind}`)?.ver_no ?? null,
      })),
      issues: [], match: null, cands: null, unmatched_reason: null,
    };
  });

  const folderOwner = assignFolders(rows, folders);
  /* 本模式的行是库中成果，没有"表格第几行"可言：把抢占提示改写成推荐序号，管理员才对得上号 */
  for (const r of rows) {
    if (r.match || !r.cands || !r.cands.length) continue;
    const best = r.cands[0];
    const ownerRow = folderOwner.get(best.folder.path)?.row;
    if (ownerRow && ownerRow !== r) {
      r.unmatched_reason = `候选文件夹「${best.folder.name}」相似度 ${Math.round(best.score * 100)}%，但已挂到推荐序号 ${ownerRow.recommend_seq ?? '（其他）'}「${ownerRow.title || ''}」；一个文件夹只能对应一项成果，请把本项材料单独建文件夹后再导`;
    }
  }
  /* 反过来也要说清楚：文件夹没挂上，可能是因为两个文件夹同指一项成果，
     而不是"库里没有这项成果"——两者要的处理完全不同（前者改包，后者补项目）。
     assignFolders 保证"一个文件夹只归一行"，所以被挤掉的文件夹要按候选关系回查是哪项成果认领了它。 */
  const claimedBy = new Map();                       // folder.path -> [{ seq, title, score }]
  for (const r of rows) for (const c of (r.cands || [])) {
    if (!claimedBy.has(c.folder.path)) claimedBy.set(c.folder.path, []);
    claimedBy.get(c.folder.path).push({ seq: r.recommend_seq, title: r.title, score: c.score });
  }
  for (const f of folders) {
    if (f.matched) continue;
    const ownerRow = folderOwner.get(f.path)?.row;
    const takers = (claimedBy.get(f.path) || []).filter(x => x.seq !== undefined);
    if (f.ambiguous) {
      f.unmatched_reason = `本文件夹与推荐序号 ${f.ambiguous.seq}「${f.ambiguous.title}」${Math.round(f.ambiguous.score * 100)}% 一致（最匹配），但该项成果已挂到另一个文件夹；两个文件夹疑似同指一项成果，一个成果只接受一个文件夹，请合并或改名后重导`;
    } else if (ownerRow) {
      f.unmatched_reason = `与推荐序号 ${ownerRow.recommend_seq ?? '—'}「${ownerRow.title || ''}」匹配的是同一个成果（相似度 ${Math.round((folderOwner.get(f.path)?.score || 0) * 100)}%），一个成果只接受一个文件夹；请合并这两个文件夹，或把本文件夹改名为该项成果自己的「推荐单位-第一完成人」`;
    } else if (takers.length) {
      const t = takers[0];
      f.unmatched_reason = `本文件夹与推荐序号 ${t.seq}「${t.title || ''}」指向同一个成果（相似度 ${Math.round(t.score * 100)}%），但该项成果已挂到别的文件夹；一个成果只接受一个文件夹，请合并材料或为本项成果单独建文件夹`;
    } else if (!f.unmatched_reason) {
      f.unmatched_reason = `未找到对应的项目：库里没有「${f.name}」这样的推荐单位+第一完成人组合，请核对项目是否已导入或文件夹命名`;
    }
  }
  for (const r of rows) {
    if (!r.match) { r.unmatched_with_material = false; continue; }
    const f = r.match.folder;
    r.matched_folder = { name: f.name, path: f.path, similarity: round3(r.match.score), how: r.match.how };
    f.matched = true; f.matched_seq = r.recommend_seq; f.matched_title = r.title; f.matched_project_id = r.project_id;
    f.similarity = round3(r.match.score); f.unmatched_reason = null;
  }
  scanFolders(zip, folders, ignoredSet);
  for (const f of folders) {
    if (f.matched) continue;
    f.unmatched_reason = (f.unmatched_reason
      || `未找到对应的项目：库里没有「${f.name}」这样的推荐单位+第一完成人组合，请核对项目是否已导入或文件夹命名`)
      + (f.file_count ? `；其内 ${f.file_count} 个文件本次忽略` : '；这是个空文件夹');
  }

  /* 逐份材料判定：待补挂 / 覆盖不记历史 / 评审已开始不动 / 内容一致不处理 */
  const stage = await importStageOf(batchId, rows.map(r => r.project_id));
  const startedOf = pid => stage.started.has(pid);
  for (const r of rows) {
    if (!r.matched_folder) continue;
    r.review_started = startedOf(r.project_id);
    const f = folders.find(x => x.path === r.matched_folder.path);
    const files = folderFiles(zip, f.path, ignoredSet);
    f.file_count = files.length;
    for (const m of IMPORT_MATERIALS) {
      const picked = pickFile(zip, f.path, m.kind, r.key.plain, ignoredSet);
      if (!picked) {
        r.issues.push({ field: m.kind, reason: `文件夹「${f.name}」内缺少${KIND_NAME[m.kind]}，本次跳过该项`, value: '', soft: true });
        continue;
      }
      if (m.kind === 'application') f.has_application = true; else f.has_annex = true;
      r.files[m.kind] = picked;
      let sha = null;
      try { sha = await digestAsync(await zip.read(picked.path)); } catch { sha = null; }
      const cur = curMap.get(`${r.project_id}|${m.kind}`);
      const slot = r.materials.find(x => x.kind === m.kind);
      slot.file = picked.name;
      slot.size = (zip.files.find(x => x.path === picked.path) || {}).size ?? null;
      slot.same_as_current = !!(sha && cur && cur.sha256 === sha);
      slot.current_sha = cur?.sha256 ?? null;
      slot.action = materialActionOf({ hasCurrent: !!cur, sameAsCurrent: slot.same_as_current, reviewStarted: r.review_started });
      if (slot.action === 'replace') slot.confirm_needed = true;
    }
    r.unmatched_with_material = Object.values(r.files).some(Boolean);
  }

  const willAttach = rows.filter(r => r.materials.some(m => willWrite(m.action)));
  const replaceSlots = rows.flatMap(r => r.materials.filter(m => m.action === 'replace'));
  const keepSlots = rows.flatMap(r => r.materials.filter(m => m.action === 'kept'));
  const summary = {
    mode: 'materials_only',
    projects_total: projects.length,
    folders_total: folders.length,
    folders_matched: folders.filter(f => f.matched).length,
    unmatched_folders: folders.filter(f => !f.matched).length,
    will_attach: willAttach.length,
    unchanged: rows.filter(r => r.materials.some(m => m.action === 'unchanged')).length,
    projects_without_material: rows.filter(r => !r.unmatched_with_material).length,
    /* 需要显式确认的覆盖：评审未开始时的同名文件替换（不记历史版本，覆盖前必须让管理员看清是哪几份） */
    will_replace: replaceSlots.length,
    replace_projects: rows.filter(r => r.materials.some(m => m.action === 'replace')).length,
    /* 评审已开始，包里带同名文件但本次不会碰它们：界面要点明"要换版本请去材料页单份上传" */
    will_keep: keepSlots.length,
    review_started: stage.started.size > 0,
    batch_status: stage.batch_status,
    would_recheck: willAttach.filter(r => ['reviewing', 'done', 'summarized'].includes(r.status)).length,
    /* 预览本身只读、不挡（管理员要能看清"解锁后到底会动哪些"），但把锁定状态一并带出去，
       界面就能在点「正式导入」之前说明为什么会被 409 拦住，而不是让人撞上去。 */
    frozen: await isBatchFrozen(batchId),
  };
  return { summary, rows, folders, warnings, ignored: located.ignored, zip };
}

export async function planMaterialsOnlyImport(buffer, { batchId }) {
  if (!batchId) throw badRequest('请先选择届次');
  await assertLegacyAwardMaterialsImport(batchId);
  return withPackage(buffer, async zip => formatMaterialsPlan(buildMaterialsPlan(buffer, { batchId, zip })));
}

/** 同一套匹配计划，但复用"已打开的包句柄"：导入作业分批推进，包只打开一次、按需取条目字节 */
export async function planMaterialsOnlyWithZip(zip, { batchId }) {
  if (!batchId) throw badRequest('请先选择届次');
  return formatMaterialsPlan(buildMaterialsPlan(null, { batchId, zip }));
}

/** 计划对象的裁剪：与 planMaterialsOnlyImport 原有返回结构逐字段一致 */
async function formatMaterialsPlan(planPromise) {
  const plan = await planPromise;
  return {
    mode: 'materials_only', dry_run: true,
    summary: plan.summary, rows: plan.rows, folders: plan.folders,
    warnings: plan.warnings, ignored: plan.ignored,
    unmatched_folders: plan.folders.filter(f => !f.matched),
  };
}

/**
 * 只导材料（分批次）。fileOverwrite 是"同名文件覆盖"的显式表态：'all' | 'none' | 逗号分隔的 project_id。
 * 评审未开始时的同名文件判定为 replace，未表态（不传该参数）与"表态为 none"都不写库，
 * 但两者在结果里分开措辞：前者是"等你确认"，后者是"你选了保持原样"——
 * 界面据此能告诉管理员下一步该点什么，而不是把"没表态"伪装成"已经决定不覆盖"。
 * 评审已开始的同名文件判定为 kept，无论怎么表态都不动，只提示改走单份上传。
 */
export async function commitMaterialsOnlyImport(buffer, opts = {}) {
  if (!opts.batchId) throw badRequest('请先选择届次');
  await assertLegacyAwardMaterialsImport(opts.batchId);
  return withPackage(buffer, zip => commitMaterialsOnlyWithZip(zip, buffer, opts));
}

async function commitMaterialsOnlyWithZip(zip, buffer, { batchId, actorId = null, fileOverwrite = null } = {}) {
  if (!batchId) throw badRequest('请先选择届次');
  /* 汇总锁定后整批拒绝：逐行 addVersion 也会挡，但接口会返回 200「导入完成 0 项」，
     管理员看不出是被锁定的，必须一进来就给 409 和中文原因。 */
  if (await isBatchFrozen(batchId)) throw conflict('本届次评审汇总已锁定，停止材料导入；确需更新请先在汇总页解锁重算');
  const plan = await buildMaterialsPlan(buffer, { batchId, zip });
  let params = null;
  try { params = await getParams(batchId); } catch { params = null; }
  const sizeCheck = await batchSizeCheckOf(batchId);
  const stated = fileOverwrite !== null && fileOverwrite !== undefined && String(fileOverwrite) !== '';
  const confirm = stated ? normalizeOverwrite(fileOverwrite) : { mode: 'none', ids: new Set() };
  const waitReason = stated ? '已选择不覆盖，保持库中当前版' : '同名文件已存在，覆盖前需确认';

  const outRows = [];
  const needsConfirm = [];
  const replaced = [];
  let attached = 0, unchanged = 0, skipped = 0, failed = 0, versions = 0, replacedCount = 0, kept = 0, recheckTotal = 0;
  let materialFailed = 0;                 // 行内单份材料读取失败：行仍可能挂接成功，但结论必须如实报出

  for (const r of plan.rows) {
    const base = {
      row_no: r.row_no, project_id: r.project_id, recommend_seq: r.recommend_seq, title: r.title,
      folder: r.matched_folder ? r.matched_folder.name : null,
      similarity: r.matched_folder ? r.matched_folder.similarity : null,
      materials: [], reason: '',
    };
    if (!r.matched_folder) { skipped += 1; outRows.push({ ...base, action: 'skipped', reason: '本包中没有与该成果对应的材料文件夹，保持待上传' }); continue; }
    /* 这一行真正要写的材料：补挂(initial)、评审前的同名覆盖(已确认)、旧作业口径的 new_version */
    const writable = [], waiting = [], keptOnes = [];
    for (const m of r.materials) {
      if (m.action === 'initial' || m.action === 'new_version') writable.push(m);
      else if (m.action === 'replace') (confirm.mode === 'none' || !shouldOverwrite(confirm, r.project_id) ? waiting : writable).push(m);
      else if (m.action === 'kept') keptOnes.push(m);
    }
    if (waiting.length) {
      /* 措辞按"有没有表态"分开：两种都没写库，但管理员要知道自己是哪一种，否则下一步该点什么说不清。 */
      for (const m of waiting) needsConfirm.push({
        project_id: r.project_id, recommend_seq: r.recommend_seq, title: r.title,
        kind: m.kind, kind_name: KIND_NAME[m.kind], file: m.file, current_ver: m.current_ver ?? null,
        folder: r.matched_folder.name, reason: waitReason,
      });
    }
    if (!writable.length) {
      if (keptOnes.length) {
        kept += keptOnes.length;
        outRows.push({ ...base, action: 'kept', materials: keptOnes.map(m => ({ kind: m.kind, name: m.name, status: 'kept', reason: '评审已开始，批量导入不改动已有材料文件' })),
          reason: '评审已开始，包内同名文件一律未改动；需要更换请在该成果的材料页单份上传新版本（会记入历史版本并触发评委重评）' });
        continue;
      }
      if (waiting.length) {
        outRows.push({ ...base, action: 'needs_confirm', materials: waiting.map(m => ({ kind: m.kind, name: m.name, status: 'needs_confirm', reason: waitReason })),
          reason: (stated ? '按你的选择未覆盖：' : '确认覆盖方式前不写入：')
            + `${waiting.map(m => KIND_NAME[m.kind]).join('、')}与库中当前版内容不同，`
            + (stated ? '保持库中当前版' : '需确认覆盖') });
        continue;
      }
      unchanged += 1;
      outRows.push({ ...base, action: 'unchanged', reason: '材料与库中当前版内容一致，未新增版本', materials: r.materials });
      continue;
    }
    try {
      for (const m of writable) {
        const mat = await ensureMaterial({ projectId: r.project_id, batchId, kind: m.kind, name: m.name, sort: IMPORT_MATERIALS.find(x => x.kind === m.kind)?.sort ?? 0 });
        let buf = null;
        try { buf = await zip.read((r.files[m.kind] || {}).path); } catch { buf = null; }
        if (!buf || !buf.length) {
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, status: 'failed', reason: `读取压缩包内文件失败：${m.file || '—'}` });
          materialFailed += 1;
          continue;
        }
        /* 落库前按当前版再判一次：计划与写入之间可能又跑过一批、或管理员手工传过。
           已经一致就别再动，尤其不能把"覆盖不记历史"变成"把管理员刚传的版本抹掉"。 */
        const cur = await db.get('SELECT * FROM material_version WHERE material_id = ? AND is_current = 1', [mat.id]);
        const sha = await digestAsync(buf);
        if (cur && String(cur.sha256) === sha) {
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, ver_no: cur.ver_no, status: 'unchanged', reason: '内容与当前版一致' });
          continue;
        }
        const note = `材料分批导入：来源文件夹「${r.matched_folder.name}」`;
        if (cur && m.action === 'replace') {
          const v = await replaceCurrentVersion({
            projectId: r.project_id, materialId: mat.id, kind: m.kind, name: m.name, buffer: buf,
            fileName: m.file, actorId, note: `批量导入覆盖（评审未开始，不记录历史版本）｜${note}`, batchSizeCheck: sizeCheck,
          });
          replacedCount += 1;
          replaced.push({ project_id: r.project_id, title: r.title, kind: m.kind, material_id: v.material_id, version_id: v.version_id,
            ver_no: v.ver_no, before: v.before, after: { sha256: v.sha256, size: v.size, file_name: m.file } });
          base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, version_id: v.version_id, ver_no: v.ver_no,
            file: m.file, size: v.size, status: 'replaced', reason: '同名文件已覆盖，未记录历史版本' });
          continue;
        }
        const v = await addVersion({
          projectId: r.project_id, materialId: mat.id, kind: m.kind, name: m.name, buffer: buf, fileName: m.file,
          changeType: cur ? 'substantive' : (m.action === 'initial' ? 'initial' : 'substantive'),
          note, actorId, batchSizeCheck: sizeCheck,
        });
        versions += 1; recheckTotal += (v.recheck && v.recheck.count) || 0;
        base.materials.push({ kind: m.kind, name: m.name, material_id: mat.id, version_id: v.version_id, ver_no: v.ver_no,
          change_type: v.change_type, file: m.file, size: v.size, status: 'ok', recheck: (v.recheck && v.recheck.count) || 0 });
      }
      for (const m of keptOnes) {
        kept += 1;
        base.materials.push({ kind: m.kind, name: m.name, status: 'kept', reason: '评审已开始，批量导入不改动已有材料文件' });
      }
      for (const m of waiting) {
        base.materials.push({ kind: m.kind, name: m.name, status: 'needs_confirm', reason: waitReason });
      }
      const miss = r.materials.filter(m => m.action === 'pending' || (!m.action && !r.files[m.kind])).map(m => m.name);
      attached += 1;
      const rc = base.materials.reduce((n, x) => n + (x.recheck || 0), 0);
      const rep = base.materials.filter(x => x.status === 'replaced').length;
      const pend = base.materials.filter(x => x.status === 'failed' || x.status === 'pending' || x.status === 'kept' || x.status === 'needs_confirm').map(x => x.name);
      base.action = 'attached';
      base.reason = [rc ? `触发 ${rc} 位专家重评` : '', rep ? `${rep} 份同名文件已覆盖（不记历史版本）` : '',
        pend.length ? `未写入 ${pend.join('、')}` : '', miss.length ? `待补传 ${miss.join('、')}` : ''].filter(Boolean).join('；')
        || '已挂接材料';
      outRows.push(base);
    } catch (e) {
      failed += 1;
      outRows.push({ ...base, action: 'failed', reason: `写入失败：${e.message}` });
    }
  }

  return {
    mode: 'materials_only', attached, unchanged, skipped, failed, versions, recheck: recheckTotal,
    material_failed: materialFailed,
    replaced: replacedCount, kept, needs_confirm: needsConfirm, replaced_detail: replaced,
    file_overwrite_mode: stated ? confirm.mode : 'undecided',
    rows: outRows, summary: plan.summary,
    unmatched_folders: plan.folders.filter(f => !f.matched),
    stats: { batch_id: batchId, projects_total: plan.summary.projects_total, folders_total: plan.summary.folders_total,
      versions_added: versions, replaced_in_place: replacedCount, kept_untouched: kept, recheck_tasks: recheckTotal,
      unmatched_folders: plan.summary.unmatched_folders },
  };
}

