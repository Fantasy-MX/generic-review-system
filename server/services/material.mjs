import { db } from '../db/index.mjs';
import config from '../config.mjs';
import { newId, nowStr } from '../lib/util.mjs';
import { getStorage, buildKey, digestAsync, extOf, withStorageKeyLock } from '../lib/storage.mjs';
import { badRequest, notFound, conflict, isUniqueClash } from '../lib/errors.mjs';
import { signatureProblem } from '../lib/file-signature.mjs';
import { fixZeroAreaCropBox } from '../lib/pdf-box.mjs';
import { isBatchFrozen } from './freeze-policy.mjs';
import { moveProject } from './states.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const execFileP = promisify(execFile);

/**
 * 「这个后缀 + 这份内容」是否配得上——两条写入通道（单份上传 addVersion、
 * 批量覆盖 replaceCurrentVersion）共用这一处判定，不许各自再写一遍。
 * 后缀白名单在届次参数里（material_allowed_ext），内容签名在 lib/file-signature.mjs，
 * 两者拦的是不同的东西：前者挡"不该收的类型"，后者挡"改名伪装"。
 */
export function assertUploadShape({ ext, fileName, buffer, batchSizeCheck }) {
  if (!ext) throw badRequest('文件缺少扩展名，无法识别类型');
  if (batchSizeCheck) {
    const { allowed, maxBytes } = batchSizeCheck;
    if (allowed.length && !allowed.includes(ext)) throw badRequest(`不支持的格式：.${ext}，允许 ${allowed.join('/')}`);
    if (maxBytes && buffer.length > maxBytes) throw badRequest(`文件超过上限 ${(maxBytes / 1024 / 1024).toFixed(0)}MB`);
  }
  const why = signatureProblem(ext, buffer);
  if (why) throw badRequest(`${why}（文件：${fileName}）`);
}

/** `/Linearized` 按 PDF 规范只出现在文件最前面的那个对象字典里（1KB 内），取 2KB 留余量 */
const LIN_HEAD_BYTES = 2048;
const hasPdfHead = buf => !!buf && buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
/**
 * 「这份是不是已经线性化过」直接读头部，不再为判一次就起一个 `qpdf --is-linearized` 子进程：
 * 多一次进程就多一次超时与失败面，而漏判的代价只是白跑一次（结果仍是同一份字节），
 * 误判的代价才是把没做的当做了。
 */
const looksLinearized = buf => buf.subarray(0, Math.min(buf.length, LIN_HEAD_BYTES)).toString('latin1').includes('/Linearized');

/** `PDF_LINEARIZE_CMD` 拆成 argv：默认值 `qpdf` 就是一个词，带前置参数时用双引号包住带空格的整段 */
function cmdArgv(raw) {
  const out = [];
  for (const m of String(raw || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * PDF 线性化（Fast Web View）：无损重排结构，让浏览器原生查看器先渲染第一页（口径见 config.pdfLinearize）。
 *
 * 三条必须遵守的顺序与不变量，改动前先读这三条：
 *  ① **必须在 `assertUploadShape()` 之前、`digestAsync()` / `buildKey()` / `storage.put()` 之前完成替换**：
 *     大小与签名校验、sha256、存储键都只能针对**最终落盘的那份字节**。线性化的输出仍以 `%PDF-` 开头，
 *     所以 `signatureProblem()` 照常放行。反过来说，原先能过大小闸的文件在结构重排后可能涨出几十 KB，
 *     贴着届次参数 `material_max_mb` 上限的扫描件会在这里被拒——这是"校验针对最终文件"的代价，
 *     比"库里存的字节与界面显示的 sha256 不是一回事"轻得多（后者会让备份清单的文件校验集体误报）。
 *  ② **绝不阻断上传**：开关关闭、体积超上限、命令不存在（ENOENT）、超时、非零退出、输出为空、
 *     输出不以 `%PDF-` 开头——任何一条都静默退回原 buffer，不报错、不 500。
 *     原因随返回值给调用方，最终进留痕的 detail（`linearized` / `linearize_skipped`），
 *     这样"这台机器到底有没有 qpdf"能在日志页被看见，而不是永远靠猜。
 *  ③ **不得在 SQLite 事务临界区内执行**：本进程是单连接 FIFO 队列，一次外部进程 + 两次全量磁盘 IO
 *     按住临界区，全场专家的提交与预览会一起停摆。三个入口都在 `db.tx()` 之外调用本函数
 *     （addVersion 里那段事务只包住"取号之后插行"），别把调用点往事务里挪。
 *
 *  另：本函数还负责把**零面积 CropBox** 归一掉（`lib/pdf-box.mjs`）。这一段必须在所有
 *  提前返回之前执行——即使线性化关闭或文件已经线性化，入库字节也必须是查看器能显示的那份，
 *  否则封面页会在 Chromium 里变成 0×0、表现为"前两页缺失"。
 *
 * @returns {Promise<{buffer: Buffer, linearized: boolean, skipped: string|null, cropbox_fixed: number}>}
 */
async function linearizePdf(buf) {
  const headOk = hasPdfHead(buf);
  const boxed = headOk ? fixZeroAreaCropBox(buf) : { buffer: buf, fixed: 0 };
  buf = boxed.buffer;
  const skip = reason => ({ buffer: buf, linearized: false, skipped: reason, cropbox_fixed: boxed.fixed });
  const cfg = config.pdfLinearize;
  if (!cfg.enabled) return skip('off');
  if (!buf || !buf.length) return skip('empty-input');
  /* 头部就不是 PDF：这一步不判真伪，交给 assertUploadShape 去给那句中文原因 */
  if (!headOk) return skip('not-pdf-head');
  const maxBytes = cfg.maxMb * 1048576;
  if (maxBytes && buf.length > maxBytes) return skip(`over-${cfg.maxMb}mb`);
  if (looksLinearized(buf)) return skip('already-linearized');
  const argv = cmdArgv(cfg.cmd);
  if (!argv.length) return skip('no-command');
  /* 临时件一律落 os.tmpdir()：仓库根目录有 node --watch 在跑，写进仓库就是一次重启风暴。
     前缀带进程号 + 时刻 + 随机尾，同机多实例与并发上传互不撞名。 */
  const base = path.join(os.tmpdir(), `grs-lin-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  const inF = `${base}-in.pdf`, outF = `${base}-out.pdf`;
  try {
    await fs.promises.writeFile(inF, buf);
    await execFileP(argv[0], [...argv.slice(1), '--linearize', inF, outF],
      { timeout: cfg.timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 });
    const out = await fs.promises.readFile(outF);
    if (!out.length) return skip('empty-output');
    if (!hasPdfHead(out)) return skip('bad-output');
    return { buffer: out, linearized: true, skipped: null, cropbox_fixed: boxed.fixed };
  } catch (e) {
    /* 命令没装（ENOENT）是单机部署最常见的"忘了 apt install qpdf"；
       超时与非零退出多半是这一份文件本身结构有问题。两种都不该把材料拒在门外。 */
    const code = String(e?.code || '');
    return skip(code === 'ENOENT' ? 'command-not-found' : e?.killed ? 'timeout' : `exit-${code || e?.signal || 'error'}`);
  } finally {
    await fs.promises.rm(inF, { force: true }).catch(() => { /* 清理失败也不能盖住材料 */ });
    await fs.promises.rm(outF, { force: true }).catch(() => { /* 同上 */ });
  }
}

/** 把线性化的结果并进取材返回值，让留痕 detail 里看得见"这一份做没做、没做是因为什么" */
const linFields = lin => ({ linearized: !!lin.linearized, linearize_skipped: lin.skipped || null,
  cropbox_fixed: Number(lin.cropbox_fixed) || 0 });

/**
 * 材料版本链：单份上传只增不删不改。
 * 上传 = 新建版本行 + 旧版本置历史（is_current=0），文件按内容寻址落存储，绝不覆盖旧文件。
 * change_type = substantive 时自动把"已提交/已重提"的专家任务置为"需重评"。
 *
 * 唯一的例外是 replaceCurrentVersion（批量导入在评审未开始时的同名覆盖）：管理员在这一步选的就是
 * "把这份文件换掉"，而且此时还没派发、没人打过分的，留一串 v1/v2/v3 只是把库搞脏——
 * 所以它改写当前版那一行，不追加版本、不触发重评。已派发或已评分的评审对象它自己会拒绝，
 * 那种情况下必须回到这里的 addVersion 走"追加版本"，历史才可追溯。
 */

export async function ensureMaterial({ projectId, batchId, kind, name, sort = 0, requirementCode = null, dbo = db }) {
  /* 读—判—插必须在同一临界区：同名材料并发首次上传时，两条请求都会读到"不存在"再 INSERT，
     第二条撞 (project_id, name) 唯一键就落成一句看不懂的 500。
     调用方可能已传入事务句柄（dbo），它本身就在临界区里，直接在该句柄上跑；
     其余情况用 db.tx 包住——SQLite 嵌套时会加入外层事务。 */
  const run = async t => {
    const existed = await t.get('SELECT * FROM material WHERE project_id = ? AND name = ?', [projectId, name]);
    if (existed) {
      /* 「移除」只是从清单里收起，不是永久墓碑：材料条目按 (project_id, name) 唯一，
         若不在重新挂接时自动恢复，管理员移除一份附件后就再也传不上去——
         导入路径会一直报"该材料已移除"，而界面上既没有"恢复"入口也不能同名新建。
         恢复只改 status，历史版本链原样保留可追溯。 */
      if (existed.status === 'removed') {
        await t.run("UPDATE material SET status = 'active' WHERE id = ?", [existed.id]);
        return { ...existed, status: 'active', restored: true };
      }
      return existed;
    }
    const id = newId();
    try {
      await t.run('INSERT INTO material (id, project_id, kind, name, sort, status, requirement_code, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [id, projectId, kind, name, sort, 'active', requirementCode, nowStr()]);
    } catch (e) {
      /* 撞唯一键＝另一个请求刚刚建好了同名材料；回读那一行当作"已存在"返回，不把并发当错误 */
      if (!isUniqueClash(e)) throw e;
      const row = await t.get('SELECT * FROM material WHERE project_id = ? AND name = ?', [projectId, name]);
      if (row) return row;
      throw e;
    }
    return t.get('SELECT * FROM material WHERE id = ?', [id]);
  };
  return typeof dbo.tx === 'function' ? dbo.tx(run) : run(dbo);
}

export async function listVersions(materialId) {
  return db.all('SELECT * FROM material_version WHERE material_id = ? ORDER BY ver_no DESC', [materialId]);
}

export async function addVersion({ projectId, materialId, kind, name, buffer, fileName, changeType = 'initial', note = '', actorId, batchSizeCheck }) {
  const proj = await db.get('SELECT * FROM project WHERE id = ?', [projectId]);
  if (!proj) throw notFound('评审对象不存在');
  if (await isBatchFrozen(proj.batch_id, { projectId })) throw conflict('评分汇总已锁定，停止一切材料更新；确有异议请由管理员解锁重算后再操作');

  const ext = extOf(fileName);
  /* 见 linearizePdf() 的纪律①：替换必须发生在大小/签名校验与 sha256 取数之前。
     这一步在 db.tx 之外（本函数里那段事务只包住"取号之后插行"）。 */
  let lin = { buffer, linearized: false, skipped: 'not-pdf' };
  if (ext === 'pdf') { lin = await linearizePdf(buffer); buffer = lin.buffer; }
  assertUploadShape({ ext, fileName, buffer, batchSizeCheck });

  const mat = materialId
    ? await db.get('SELECT * FROM material WHERE id = ? AND project_id = ?', [materialId, projectId])
    : await ensureMaterial({ projectId, batchId: proj.batch_id, kind, name: name || fileName, requirementCode: kind === 'other' ? name : null });
  if (!mat) throw notFound('材料不存在');
  if (mat.status === 'removed') throw conflict('该材料已移除，如需更新请先恢复或新建材料');

  const hash = await digestAsync(buffer);
  const storage = await getStorage();
  const verId = newId();
  /* 版本号是"读最大值 +1"，而读号与插行之间还夹着一次对象上传：管理员双击、压缩包导入与
     单份上传撞在同一项评审对象上时，两个请求会读到同一个号，第二个撞 UNIQUE(material_id, ver_no)，
     界面上就是一句英文唯一约束错误的 500（材料其实没坏，但没人看得懂）。
     整段「取号 → 写对象 → 插行」重来一次即可拿到下一个号；只在撞唯一键且没试满时重试，
     别的错误照原样抛，不借重试把真问题咽掉。 */
  let verNo = 0, key = '', recheck = { tasks: [], count: 0 };
  for (let attempt = 1; ; attempt++) {
    const maxRow = await db.get('SELECT MAX(ver_no) AS m FROM material_version WHERE material_id = ?', [mat.id]);
    verNo = (maxRow?.m || 0) + 1;
    key = buildKey({ batchId: proj.batch_id, projectId, kind: mat.kind, verNo, ext, hash });
    /* put 对已存在键会复查完整 sha256 与 size；不能只用 exists 跳过，否则坏对象会被再次引用。 */
    await storage.put(key, buffer);
    try {
      await db.tx(async t => {
        if (await isBatchFrozen(proj.batch_id, { projectId })) throw conflict('评分汇总已锁定，停止一切材料更新；确有异议请由管理员解锁重算后再操作');
        const liveMat = await t.get('SELECT status FROM material WHERE id = ?', [mat.id]);
        if (!liveMat || liveMat.status !== 'active') throw conflict('材料已移除，不能新增版本；请先恢复材料');
        await t.run('UPDATE material_version SET is_current = 0 WHERE material_id = ? AND is_current = 1', [mat.id]);
        await t.run(`INSERT INTO material_version (id, material_id, project_id, ver_no, storage_key, file_name, ext, mime,
            size_bytes, sha256, change_type, change_note, is_current, uploaded_by, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
          [verId, mat.id, projectId, verNo, key, fileName, ext, null, buffer.length, hash, changeType, note, actorId, nowStr()]);
        await t.run('UPDATE project SET updated_at = ? WHERE id = ?', [nowStr(), projectId]);
        if (changeType === 'substantive') recheck = await triggerRecheck(projectId, note);
      });
      break;
    } catch (e) {
      /* 版本冲突只回滚数据库，绝不删除刚写的对象：另一并发请求可能已引用同一内容键。
         最坏留下一个孤儿对象，也不能把仍在使用的材料删成悬空引用。 */
      if (!isUniqueClash(e, 'ver_no')) throw e;
      /* 每轮重读最大值，号会自然往前走；同一份材料真被七八个请求同时抢是极端情况，
         这时给一句中文「正在同时更新」而不是把英文唯一约束错误抛给界面。 */
      if (attempt >= 8) throw conflict('同一份材料正在被同时更新，请等几秒后重新上传');
      await new Promise(r => setTimeout(r, 10 + Math.floor(Math.random() * 40)));
    }
  }

  return { material_id: mat.id, version_id: verId, ver_no: verNo, storage_key: key, size: buffer.length,
    sha256: hash, change_type: changeType, recheck, ...linFields(lin) };
}

/**
 * 同名文件"原地替换"当前版：只给评审开始前的批量导入用。
 *
 * 与 addVersion 的区别正是要点——**不新增版本行**。需求允许"正式启动前批量覆盖且不留历史版本"，
 * 因为这时材料还没进过任何专家的手，留一串 v1/v2/v3 对后面没有任何意义，反而让材料页的历史下拉
 * 与新旧对照变成噪音。物理对象仍然是"写新的、删旧的"，不做原地写覆盖（内容寻址的键天然不允许）。
 *
 * 这道口子有两层保险：调用方只在"评审未开始"时走这里，这里再自己查一遍
 * ——只要这项评审对象已经派发过任务或已有任何评分记录，就直接拒绝，宁可让管理员改走单份上传新版本。
 * 旧文件的指纹、字节数与文件名进留痕（detail.before），事后仍能说清楚"当时换掉了哪一份"。
 */
export async function replaceCurrentVersion({ projectId, materialId, kind, name, buffer, fileName, actorId, note = '', batchSizeCheck }) {
  const proj = await db.get('SELECT * FROM project WHERE id = ?', [projectId]);
  if (!proj) throw notFound('评审对象不存在');
  if (await isBatchFrozen(proj.batch_id, { projectId })) throw conflict('评分汇总已锁定，停止一切材料更新；确有异议请由管理员解锁重算后再操作');

  const mat = materialId
    ? await db.get('SELECT * FROM material WHERE id = ? AND project_id = ?', [materialId, projectId])
    : await ensureMaterial({ projectId, batchId: proj.batch_id, kind, name: name || fileName, requirementCode: kind === 'other' ? name : null });
  if (!mat) throw notFound('材料不存在');
  if (mat.status === 'removed') throw conflict('该材料已移除，如需更新请先恢复或新建材料');

  const used = await db.get(
    `SELECT (SELECT COUNT(*) FROM assign_task WHERE project_id = ?) AS tasks,
            (SELECT COUNT(*) FROM review_submission WHERE project_id = ?) AS subs`, [projectId, projectId]);
  if (Number(used?.tasks || 0) > 0 || Number(used?.subs || 0) > 0) {
    throw conflict('该项评审对象已进入评审派发，批量导入不再覆盖文件；请改用单份上传新版本（会记入历史版本并触发重评）');
  }

  const ext = extOf(fileName);
  /* 同 addVersion：批量导入的同名覆盖也必须在校验与取指纹之前换好字节，
     否则 material_version.sha256 记的是"线性化前"的号，落盘的却是线性化后的文件。
     线性化仍在 db.tx 之外（下面只有 used 复查与 UPDATE 进临界区），外部进程不会落进临界区。 */
  let lin = { buffer, linearized: false, skipped: 'not-pdf' };
  if (ext === 'pdf') { lin = await linearizePdf(buffer); buffer = lin.buffer; }
  assertUploadShape({ ext, fileName, buffer, batchSizeCheck });

  const cur = await db.get('SELECT * FROM material_version WHERE material_id = ? AND is_current = 1', [mat.id]);
  if (!cur) throw badRequest('该材料尚无当前版本，请直接上传（首个版本本就不存在历史）');

  const hash = await digestAsync(buffer);
  const storage = await getStorage();
  const key = buildKey({ batchId: proj.batch_id, projectId, kind: mat.kind, verNo: cur.ver_no, ext, hash });
  /* 对象先写（与 addVersion 同一纪律：外部 IO 不进临界区），put 自行校验已存在的同键对象。 */
  await storage.put(key, buffer);
  /* 任何内容覆盖都会清掉伴生预览：DOCX→DOCX 若保留旧 preview_key，专家看到的是上一份材料的 PDF。 */
  const previewCleared = !!cur.preview_key;
  await withStorageKeyLock(cur.storage_key, async () => {
    try {
      await db.tx(async t => {
        if (await isBatchFrozen(proj.batch_id, { projectId })) throw conflict('评分汇总已锁定，停止一切材料更新；确有异议请由管理员解锁重算后再操作');
        /* used 复查与 UPDATE 必须在同一临界区：从上面那次检查到这里之间，评审对象可能刚被派发任务
           或刚有评分落库，此时再就地覆盖就不留历史版本，等于把已经在评委手里的材料悄悄换掉。 */
        const liveUsed = await t.get(
          `SELECT (SELECT COUNT(*) FROM assign_task WHERE project_id = ?) AS tasks,
                  (SELECT COUNT(*) FROM review_submission WHERE project_id = ?) AS subs`, [projectId, projectId]);
        if (Number(liveUsed?.tasks || 0) > 0 || Number(liveUsed?.subs || 0) > 0) {
          throw conflict('该项评审对象已进入评审派发，批量导入不再覆盖文件；请改用单份上传新版本（会记入历史版本并触发重评）');
        }
        const liveCur = await t.get('SELECT * FROM material_version WHERE id = ? AND is_current = 1', [cur.id]);
        if (!liveCur) throw conflict('材料当前版本已变化，请重新解析后再覆盖');
        const upd = await t.run(
          `UPDATE material_version SET storage_key = ?, file_name = ?, ext = ?, size_bytes = ?, sha256 = ?, change_note = ?, preview_key = NULL, uploaded_by = ?
           WHERE id = ? AND is_current = 1 AND COALESCE(storage_key,'') = ?
             AND EXISTS (SELECT 1 FROM material m WHERE m.id = ? AND m.status = 'active')`,
          [key, fileName, ext, buffer.length, hash, note || liveCur.change_note,
            actorId || liveCur.uploaded_by, liveCur.id, cur.storage_key || '', mat.id]);
        if (Number(upd?.changes || 0) !== 1) throw conflict('材料当前版本刚被其他操作更新，请刷新后重试');
        await t.run('UPDATE project SET updated_at = ? WHERE id = ?', [nowStr(), projectId]);
      });
    } catch (e) {
      /* 不自动删除失败写入：并发请求可能已经引用该对象。孤儿对象由后台回收，悬空引用不可接受。 */
      throw e;
    }
    /* 旧对象删不掉只留一个孤儿文件，不能让这一点小事把已经写好的替换回滚成"导入失败"。
       删除必须在旧键互斥锁内，并同时复查 storage_key 与 preview_key；内容寻址只保证同键同内容，
       不保证只有当前版本引用它。 */
    if (key !== cur.storage_key) {
      const ref = await db.get(`SELECT (SELECT COUNT(*) FROM material_version WHERE storage_key = ?)
        + (SELECT COUNT(*) FROM material_version WHERE preview_key = ?) AS c`, [cur.storage_key, cur.storage_key]);
      if (Number(ref?.c || 0) === 0) await storage.remove(cur.storage_key).catch(() => {});
    }
  });

  return {
    material_id: mat.id, version_id: cur.id, ver_no: cur.ver_no, storage_key: key,
    size: buffer.length, sha256: hash, replaced: true, preview_cleared: previewCleared,
    ...linFields(lin),
    before: { storage_key: cur.storage_key, sha256: cur.sha256, size: cur.size_bytes, file_name: cur.file_name, ext: cur.ext },
  };
}

/** 实质修改 → 已提交评分的专家任务自动置为"需重评"；未打分的专家直接看到新版本（无需变更状态） */
export async function triggerRecheck(projectId, note) {
  const tasks = await db.all(
    "SELECT t.*, a.name AS expert_name FROM assign_task t JOIN account a ON a.id = t.expert_id WHERE t.project_id = ? AND t.active_key IS NOT NULL AND t.status IN ('submitted','resubmitted')",
    [projectId]);
  await db.tx(async t => {
    for (const task of tasks) {
      await t.run("UPDATE assign_task SET status = 'needs_recheck' WHERE id = ?", [task.id]);
      await t.run('UPDATE review_sheet SET updated_at = ? WHERE task_id = ?', [nowStr(), task.id]);
    }
    /* 已完成的项目出现"需重评"任务时，项目本身必须回到评审中；
       否则看板出现"已完成却还有需重评"，重评提交后也不会自动回到已完成。 */
    if (tasks.length) {
      const p = await t.get('SELECT * FROM project WHERE id = ?', [projectId]);
      if (p?.status === 'done') {
        await moveProject(t, p, 'reviewing', { reason: `材料实质修改，需重评：${String(note || '').slice(0, 120)}` });
      }
    }
  });
  return { count: tasks.length, note, tasks: tasks.map(t => ({ task_id: t.id, expert: t.expert_name })) };
}

/** 挂 PDF 预览伴生文件（Word 等不可原生内联的材料由管理员上传或转换后生成） */
export async function attachPreview({ versionId, buffer, fileName, actorId }) {
  const ver = await db.get('SELECT * FROM material_version WHERE id = ?', [versionId]);
  if (!ver) throw notFound('材料版本不存在');
  if (extOf(fileName) !== 'pdf') throw badRequest('预览伴生文件必须是 PDF');
  /* H-07：伴生 PDF 是专家实际看到的字节，不能绕开材料写入的几道闸：
     汇总锁定后不得再换、已移除材料不得再挂、只能挂当前版（历史版不得改写渲染内容）、体积仍受全局上限约束。 */
  const proj = await db.get('SELECT batch_id FROM project WHERE id = ?', [ver.project_id]);
  if (!proj) throw notFound('评审对象不存在');
  if (await isBatchFrozen(proj.batch_id, { projectId: ver.project_id })) throw conflict('评分汇总已锁定，停止一切材料更新；确有异议请由管理员解锁重算后再操作');
  const mat = await db.get('SELECT status FROM material WHERE id = ?', [ver.material_id]);
  if (!mat || mat.status !== 'active') throw conflict('该材料已移除，不能再挂预览伴生文件');
  if (!Number(ver.is_current)) throw conflict('只能为当前版本挂预览伴生文件；历史版本请先恢复为当前版');
  if (Number(buffer?.length || 0) > config.storage.maxBytes) {
    throw badRequest(`预览伴生文件超过上限 ${Math.round(config.storage.maxBytes / 1048576)}MB`);
  }
  /* 伴生 PDF 才是取流时真正被浏览器当 PDF 内联渲染的那份字节（Word 材料的首屏快慢决定于它），
     所以这条入口同样要线性化——而且必须在下面的签名校验与 key 计算之前换好字节。 */
  const lin = await linearizePdf(buffer);
  buffer = lin.buffer;
  /* 线性化可能让文件变大，体积闸必须针对最终落盘字节再判一次。 */
  if (Number(buffer?.length || 0) > config.storage.maxBytes) {
    throw badRequest(`预览伴生文件超过上限 ${Math.round(config.storage.maxBytes / 1048576)}MB`);
  }
  /* 伴生文件是取流时唯一会被当 PDF 内联渲染的那份字节（`ext` 在这里被强制成 'pdf'），
     所以它必须和单份上传受同一条判据：只认后缀不认内容时，一份根本不是 PDF 的文件挂上来，
     管理员界面记一句"上传成功"，而专家点开看到的是打不开的文件——评审现场没人会把这个
     归因到"三个月前挂的伴生文件"。 */
  const why = signatureProblem('pdf', buffer);
  if (why) throw badRequest(`${why}（预览伴生文件：${fileName}）`);
  const storage = await getStorage();
  const key = buildKey({ batchId: proj.batch_id, projectId: ver.project_id, kind: `preview-${ver.material_id.slice(0, 6)}`, verNo: ver.ver_no, ext: 'pdf', hash: await digestAsync(buffer) });
  await withStorageKeyLock(key, async () => {
    /* put 与挂库/失败清理共用同一把键锁：否则另一请求可能在本请求删除“未引用”对象后，
       刚好把同一键写进数据库，形成悬空 preview_key。 */
    await storage.put(key, buffer);
    try {
      await db.tx(async t => {
        /* 线性化/对象写入可能耗时，期间材料可能被移除、版本可能切换、汇总可能锁定。
           写库前在同一事务里复检，并用 preview_key 基线 CAS，避免覆盖另一并发挂载。 */
        const liveMat = await t.get('SELECT status FROM material WHERE id = ?', [ver.material_id]);
        if (!liveMat || liveMat.status !== 'active') throw conflict('材料状态已变化，不能挂预览伴生文件');
        const liveVer = await t.get('SELECT is_current FROM material_version WHERE id = ?', [ver.id]);
        if (!liveVer || !Number(liveVer.is_current)) throw conflict('材料当前版本已变化，请刷新后重试');
        /* 冻结判据只用 freeze-policy 那一处实现：原先自己抄了一份"按 project_id 取任意一条 link"，
           多阶段届次里拿到的可能是历史阶段的组，于是查的是**另一个组**的快照——
           当前组已锁定时仍能挂上预览文件（绕过 §8 冻结），或反过来误拦正常操作。 */
        if (await isBatchFrozen(proj.batch_id, { projectId: ver.project_id, runner: t })) {
          throw conflict('评分汇总已锁定，停止一切材料更新；确有异议请由管理员解锁重算后再操作');
        }
        const upd = await t.run('UPDATE material_version SET preview_key = ? WHERE id = ? AND is_current = 1 AND COALESCE(preview_key,\'\') = ?',
          [key, ver.id, ver.preview_key || '']);
        if (!Number(upd?.changes || 0)) throw conflict('预览伴生文件刚被其他操作更新，请刷新后重试');
      });
    } catch (e) {
      /* 持锁复查两列引用后再删失败写入，避免误删另一并发操作正在使用的同一对象。 */
      const ref = await db.get(`SELECT (SELECT COUNT(*) FROM material_version WHERE storage_key = ?)
        + (SELECT COUNT(*) FROM material_version WHERE preview_key = ?) AS c`, [key, key]);
      if (Number(ref?.c || 0) === 0) await storage.remove(key).catch(() => {});
      throw e;
    }
  });
  return { version_id: versionId, preview_key: key, actor: actorId, ...linFields(lin) };
}

export async function removeMaterial(materialId, actorId) {
  const mat = await db.get('SELECT * FROM material WHERE id = ?', [materialId]);
  if (!mat) throw notFound('材料不存在');
  const batchId = (await db.get('SELECT batch_id FROM project WHERE id = ?', [mat.project_id]))?.batch_id;
  if (await isBatchFrozen(batchId, { projectId: mat.project_id })) {
    throw conflict('汇总已锁定，不能调整材料');
  }
  /* 软删除：只改状态并收起当前版，历史版本链原样保留（可追溯、重新导入同名材料可恢复）。
     **评审已开始后同样可用**——"撤销附件 → 重新导入补挂"是导入流程的合法动作（check-import-by-stage §3
     以它为前置步骤），界面只在"尚未分发"时露出删除按钮属于 UI 便利性取舍，不代表接口禁用。
     已分发后想更正内容，优先走「上传新版本」（会触发评委重评）。 */
  let recheckCount = 0;
  await db.tx(async t => {
    const live = await t.get('SELECT status FROM material WHERE id = ?', [materialId]);
    if (!live) throw notFound('材料不存在');
    if (live.status === 'removed') return;
    if (await isBatchFrozen(batchId, { projectId: mat.project_id })) throw conflict('汇总已锁定，不能调整材料');
    await t.run("UPDATE material SET status = 'removed' WHERE id = ? AND status = 'active'", [materialId]);
    await t.run('UPDATE material_version SET is_current = 0 WHERE material_id = ?', [materialId]);
    /* 移除已评分材料与任务失效必须同事务，避免 removed 与新 is_current 并存，或任务仍显示已提交。 */
    const tasks = await t.all("SELECT id FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL AND status IN ('submitted','resubmitted')", [mat.project_id]);
    for (const task of tasks) {
      await t.run("UPDATE assign_task SET status = 'needs_recheck' WHERE id = ?", [task.id]);
      await t.run('UPDATE review_sheet SET updated_at = ? WHERE task_id = ?', [nowStr(), task.id]);
    }
    recheckCount = tasks.length;
    if (tasks.length) {
      const p = await t.get('SELECT * FROM project WHERE id = ?', [mat.project_id]);
      if (p?.status === 'done') await moveProject(t, p, 'reviewing', { reason: '材料移除，需重新评审' });
    }
  });
  return { material_id: materialId, actor: actorId, recheck_count: recheckCount };
}
