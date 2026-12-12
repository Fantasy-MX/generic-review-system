import { db } from '../db/index.mjs';
import config from '../config.mjs';
import { newId, nowStr, clean, js, j, addMinutes } from '../lib/util.mjs';
import { ApiError, badRequest, notFound, conflict } from '../lib/errors.mjs';
import { getStorage, digestAsync, withStorageKeyLock } from '../lib/storage.mjs';
import { openPackageFromStorage } from '../lib/archive.mjs';
import { planMaterialsOnlyWithZip, batchSizeCheckOf, normalizeOverwrite, shouldOverwrite, assertLegacyAwardMaterialsImport } from '../services/package-import.mjs';
import { IMPORT_MATERIALS } from '../services/xlsx-import.mjs';
import { ensureMaterial, addVersion, replaceCurrentVersion } from '../services/material.mjs';
import { isBatchFrozen } from './freeze-policy.mjs';
import { projectReadiness } from '../services/readiness.mjs';

/**
 * 大材料包的导入作业：把"一次 HTTP 请求做完所有事"拆成
 *   计划一次（plan）→ 分批推进（advance，每批一个请求）→ 收尾（finish）。
 *
 * 为什么必须拆：云托管网关有请求时长上限，而一个 2GB 包里可能有 200 份 PDF，
 * 每份都要解压、算指纹、写对象存储、建版本记录、必要时触发重评。
 * 放在一个请求里必然超时，而且超时后状态不明——管理员只能整包重传。
 * 拆成客户端驱动的分批推进后：
 *   · 单请求工作量有硬预算（条数 + 毫秒），永远不会顶到网关上限；
 *   · 每条独立提交、独立记账，失败只影响那一条，可单条重试；
 *   · 关掉页面、刷新、换个浏览器都能从数据库里的断点继续；
 *   · 进度与失败清单是查库得到的真值，不是前端的乐观估计。
 * 包体只驻留"中央目录 + 当前这一条"，见 lib/unzip.mjs 的 openStorageZip。
 */

const ITEM_MAX_ATTEMPTS = 3;
const DEFAULT_BATCH = 5;
const MAX_BATCH = 20;
const DEFAULT_BUDGET_MS = 12000;
/* 客户端可调的时间预算上限：留出响应回程与网关余量，也不允许"一次跑完整包"。 */
const MAX_BUDGET_MS = 25000;

/** 删除后复查对象确实不存在；兼容会吞删除错误的存储驱动，并把真实字节数留给调用方落账。 */
async function removeImportPackage(packageKey) {
  return withStorageKeyLock(packageKey, async () => {
    const storage = await getStorage();
    const had = await storage.exists(packageKey);
    const bytes = had ? await storage.size(packageKey) : 0;
    await storage.remove(packageKey);
    if (await storage.exists(packageKey)) throw new Error('暂存包删除后仍存在');
    return bytes;
  });
}

function packageCleanupError(e) {
  return `暂存包清理失败，请重试：${String(e?.message || e).slice(0, 360)}`;
}

const KIND_NAME = { application: '教学成果奖申报书', annex: '教学成果奖申报书附件' };
/**
 * 条目状态与处理方式的中文口径：界面（含作业清单、失败原因表）按这一份渲染，不再自己抄一份。
 *
 * 一组是"这次要动什么"（action，计划时定死），一组是"动完了没有"（status，推进时改写）：
 *   replaced  评审未开始，同名文件已就地覆盖当前版——不产生历史版本，所以状态必须与 done 分开，
 *             管理员在清单里要能一眼看出哪几份是"没有退路的覆盖"
 *   kept      评审已开始，包里的同名文件一律不碰（换版本必须走材料页单份上传，那才记历史、才触发重评）
 *   declined  管理员确认覆盖方式时选了"不改已有文件"，这份材料保持库中当前版
 * 三个都不写库，因此与 unchanged/skipped 一样属于"已落定"，不占推进批次。
 */
export const IMPORT_ITEM_STATUS = {
  pending: '待处理', doing: '进行中', done: '已入库', replaced: '已覆盖（不记历史版本）',
  unchanged: '内容一致', kept: '未改动（评审已开始）', declined: '未确认覆盖，保持当前版',
  skipped: '本包无该材料', failed: '失败', cancelled: '已取消',
};
export const IMPORT_ACTIONS = {
  initial: '首次挂接', replace: '同名覆盖（不记历史版本）', unchanged: '内容一致，不处理',
  kept: '评审已开始，不改动', skip: '本包未含该材料', new_version: '新增版本（实质修改）',
};
/** 不再需要推进处理的条目状态（进度、收尾判定都用这一份，避免各处再各自列一遍） */
const SETTLED_STATUS = ['done', 'replaced', 'unchanged', 'kept', 'declined', 'skipped'];
/** 覆盖方式的中文口径：确认框、作业详情、留痕详情共用，免得界面自己翻译成第三种说法 */
export const OVERWRITE_MODE_LABEL = {
  all: '全部覆盖（不记录历史版本）', none: '保留库中当前版，只挂缺失的', ids: '逐条指定覆盖',
};

const sortOf = kind => IMPORT_MATERIALS.find(m => m.kind === kind)?.sort ?? 0;

/* addVersion 提交后、条目落 done 前崩溃，重试靠当前版上的条目标记 + 写入前记下的输入 SHA 恢复。
   不能只比文件 SHA：PDF 线性化会改变落库字节，原始输入 SHA 与 material_version.sha256 不同。
   replace 分支不新增版本，也不使用此标记，保持其就地覆盖语义。 */
const importVersionNote = (item, sha) => `大文件分批导入：来源文件夹「${item.folder || ''}」[import-item:${item.id} sha:${sha || ''}]`;

/** 每个"评审对象 × 材料"是一条 item；内容一致的直接记 unchanged，不占用推进批次 */
export async function planImportJob({ batchId, uploadId, actorId }) {
  if (!batchId) throw badRequest('请先选择届次');
  await assertLegacyAwardMaterialsImport(batchId);
  if (await isBatchFrozen(batchId)) throw conflict('本届次评审汇总已锁定，停止材料导入；确需更新请先在汇总页解锁重算');
  const s = await db.get('SELECT * FROM upload_session WHERE id = ?', [clean(uploadId, 64)]);
  if (!s) throw notFound('上传会话不存在或已清理');
  if (s.batch_id !== batchId) throw badRequest('上传会话与所选届次不一致');
  if (s.status !== 'merged') throw conflict('该上传尚未合并完成，不能开始导入');
  /* H-04：查重与建单放进同一事务。原先查与插之间隔着 await，并发两个"计划"请求
     都能看到"没有活动作业"，随后各建一单，重复追加材料版本。SQLite 写事务天然互斥。 */
  const id = await db.tx(async t => {
    /* 与 GC 抢同一会话行：GC 先认领过期则这里必须拒绝，不能刚建完作业包就被删。 */
    const liveUpload = await t.get('SELECT * FROM upload_session WHERE id=?', [s.id]);
    if (!liveUpload || liveUpload.status !== 'merged' || liveUpload.batch_id !== batchId) {
      throw conflict('上传会话状态已变化，请刷新后重试');
    }
    const running = await t.get(
      "SELECT id FROM import_job WHERE upload_id = ? AND status IN ('planning','planned','running')", [s.id]);
    if (running) throw conflict('这个包已经发起过导入作业，请继续该作业而不是重复创建', { job_id: running.id });
    const jobId = newId();
    await t.run(
      `INSERT INTO import_job (id, batch_id, upload_id, mode, status, file_name, package_key, package_bytes,
         total_items, done_items, failed_items, stats_json, created_by, created_at, updated_at)
       VALUES (?,?,?,?, 'planning', ?,?,?,0,0,0,'{}',?,?,?)`,
      [jobId, batchId, liveUpload.id, 'materials_only', liveUpload.file_name || 'package.zip', liveUpload.package_key, Number(liveUpload.size_bytes),
        clean(actorId, 64) || null, nowStr(), nowStr()]);
    return jobId;
  });

  let plan = null;
  try {
    const storage = await getStorage();
    /* N-5：包句柄必须关。原先 plan 成功后句柄就丢在原地，RAR 每计划一次都留下一份解压副本，
       直到临时盘被一点点吃满。这里 finally 里关，解析抛错也不漏。 */
    const zip = await openPackageFromStorage(storage, s.package_key);
    try {
      /* H-5 心跳：大包解析（逐条指纹、目录匹配）可能花上几分钟，updated_at 不动的话
         会被 reviveStalledJobs 的超龄阈值误判成"计划中断"整单标失败。进解析前、出解析后各碰一次时间。 */
      await db.run('UPDATE import_job SET updated_at=? WHERE id=?', [nowStr(), id]);
      plan = await planMaterialsOnlyWithZip(zip, { batchId });
      await db.run('UPDATE import_job SET updated_at=? WHERE id=?', [nowStr(), id]);
    } finally { await zip.close().catch(() => {}); }
  } catch (e) {
    await db.run("UPDATE import_job SET status='failed', error=?, updated_at=? WHERE id=?", [String(e.message).slice(0, 480), nowStr(), id]);
    throw badRequest(`解析材料包失败：${e.message}`);
  }

  const items = [];
  for (const [i, row] of (plan.rows || []).entries()) {
    if (!row.matched_folder) continue;
    for (const m of row.materials || []) {
      const file = (row.files || {})[m.kind];
      if (!file) {                                   // 本包没有这份材料：不是错误，批次里如实跳过
        items.push({ ordinal: items.length + 1, project_id: row.project_id, recommend_seq: row.recommend_seq, title: row.title,
          folder: row.matched_folder.name, kind: m.kind, file_path: null, file_name: null, size_bytes: 0,
          action: 'skip', status: 'skipped', sha256: null, error: '本包内未找到该材料，待后续批次上传' });
        continue;
      }
      /* 计划已经按评审阶段判好了每份材料要做什么，这里只照抄，绝不在作业里另判一次
         （两处判断迟早分叉，分叉的表现是"预览说会覆盖、执行时却建了新版本"）。 */
      const action = ['initial', 'replace', 'unchanged', 'kept'].includes(m.action)
        ? m.action : (m.action === 'new_version' ? 'new_version' : 'initial');
      const settledNow = action === 'unchanged' ? 'unchanged' : (action === 'kept' ? 'kept' : null);
      items.push({ ordinal: items.length + 1, project_id: row.project_id, recommend_seq: row.recommend_seq, title: row.title,
        folder: row.matched_folder.name, kind: m.kind, file_path: file.path, file_name: file.name,
        size_bytes: Number(file.size || 0), action,
        status: settledNow || 'pending', sha256: null,
        error: settledNow === 'kept' ? '评审已开始，包内同名文件不改动；如需更换请在该评审对象的材料页单份上传新版本' : null });
    }
  }
  const pending = items.filter(x => x.status === 'pending').length;
  const replaceItems = items.filter(x => x.action === 'replace');
  const stats = {
    projects_total: plan.summary?.projects_total ?? 0,
    folders_total: plan.summary?.folders_total ?? 0,
    folders_matched: plan.summary?.folders_matched ?? 0,
    unmatched_folders: (plan.folders || []).filter(f => !f.matched)
      .map(f => ({ name: f.name, file_count: f.file_count ?? 0, reason: f.unmatched_reason || '' })),
    will_attach: plan.summary?.will_attach ?? 0,
    unchanged: plan.summary?.unchanged ?? 0,
    projects_without_material: plan.summary?.projects_without_material ?? 0,
    would_recheck: plan.summary?.would_recheck ?? 0,
    /* 阶段分流的结果原样带到作业上：界面据此决定要不要摆出"同名文件覆盖方式"这一问，
       推进时再也不会凭包内容自己猜。file_overwrite 建作业时为 null＝还没表态。 */
    batch_status: plan.summary?.batch_status ?? null,
    review_started: plan.summary?.review_started === true,
    will_replace: replaceItems.length,
    replace_projects: [...new Set(replaceItems.map(x => x.project_id))].length,
    will_keep: items.filter(x => x.action === 'kept').length,
    /* 要不要表态＝will_replace>0 且作业上还没有 file_overwrite；"还欠几次表态"是作业当前状态，
       由 getImportJob 的 needs_overwrite_decision 给出，这里不重复记一份同名不同型的字段。 */
    file_overwrite: null,
    warnings: plan.warnings || [],
  };
  const already = items.length - pending;          // unchanged / skipped 直接算已完成，不占推进批次
  /* 作业行先建（planning 让界面能看见进度），但条目落库与"计划完成"必须在同一事务：
     中途被发布或断电时，要么这一批条目与 planned 状态一起落库，要么整段回滚，
     不会留下一个永远 planning、又被"该包已发起作业"挡住无法重建的空壳。 */
  try {
    await db.tx(async t => {
      for (const it of items) {
        await t.run(
          `INSERT INTO import_job_item (id, job_id, ordinal, project_id, recommend_seq, title, folder, kind,
             file_path, file_name, size_bytes, action, status, error, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [newId(), id, it.ordinal, it.project_id || null, it.recommend_seq ?? null, it.title || null, it.folder || null,
            it.kind || null, it.file_path, it.file_name, it.size_bytes, it.action, it.status, it.error, nowStr()]);
      }
      await t.run("UPDATE import_job SET status='planned', total_items=?, done_items=?, stats_json=?, updated_at=? WHERE id=?",
        [pending, already, js(stats), nowStr(), id]);
    });
  } catch (e) {
    /* 计划解析成功但条目落库失败：不能留下永远 planning 的空壳，否则后续重建会被活动作业检查挡住。 */
    await db.run("UPDATE import_job SET status='failed', error=?, updated_at=? WHERE id=?",
      [`计划落库失败：${String(e.message || e).slice(0, 450)}`, nowStr(), id]).catch(() => {});
    throw e;
  }
  return getImportJob(id);
}

/**
 * 推进一批。逐条认领（UPDATE ... WHERE status='pending' 影响行数为 1 才算拿到），
 * 因此两个管理员同时点"继续"也不会把同一条材料传两遍。
 * 每批有两条上限：条数与毫秒预算，任一触顶就带着已完成的部分返回——绝不把请求拖到网关超时。
 *
 * 覆盖表态是这一条通道上的硬闸：计划里判定为 replace 的条目（评审未开始的同名覆盖、不记历史版本）
 * 在管理员表态之前一律不动手。表过态之后，没被覆盖的条目当场落成 declined，之后每批读同一份决定。
 */
const REASON_DECLINED = '确认覆盖方式时选择保留库中当前版，本包内这份文件未写入';

/** 作业 stats_json 里已记录的覆盖表态；null＝还没表过态 */
function decisionOf(stats) {
  const raw = (stats || {}).file_overwrite;
  if (!raw || typeof raw !== 'object') return null;
  if (!['all', 'none', 'ids'].includes(raw.mode)) return null;
  return normalizeOverwrite(raw.mode === 'ids' ? (raw.ids || []) : raw.mode);
}

/**
 * 记下"包里的同名文件怎么处理"：'all' 全部覆盖 | 'none' 都不覆盖（只挂缺失的） | 逐条 project_id。
 * 一个作业只能下这一次决定——决定之后没被覆盖的条目已落成 declined（库里当前版原样保留），
 * 中途改主意会让清单和实际写入对不上，想换做法只能取消本作业、用新包重发。
 */
export async function setJobOverwrite({ jobId, fileOverwrite, actorId }) {
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [clean(jobId, 64)]);
  if (!job) throw notFound('导入作业不存在');
  if (job.status === 'done' || job.status === 'cancelled') throw conflict('该作业已结束，不能再更改材料覆盖方式');
  if (await isBatchFrozen(job.batch_id)) throw conflict('本届次汇总已锁定，不能更改导入范围');

  const stats = j(job.stats_json, {});
  const dec = normalizeOverwrite(fileOverwrite);
  const had = decisionOf(stats);
  if (had) {
    const same = had.mode === dec.mode && [...had.ids].sort().join(',') === [...dec.ids].sort().join(',');
    if (!same) throw conflict(`本作业已确认过同名文件的处理方式（${OVERWRITE_MODE_LABEL[had.mode]}），不能中途改换；`
      + '如确需改变，请取消本作业后用新的压缩包重新发起导入');
  }
  let declined = 0;
  stats.file_overwrite = { mode: dec.mode, ids: [...dec.ids], decided_at: nowStr(), decided_by: clean(actorId, 64) || null };
  /* H-05：CAS 与"把未选中的条目改成 declined"必须同一事务。
     原先先改条目、再 CAS；CAS 失败（另一请求先赢）时，本次写下的 declined 无法回滚，
     清单就会出现"已选全部覆盖，却有一部分被标成保留"的自相矛盾。 */
  const okCas = await db.tx(async t => {
    const cas = await t.run("UPDATE import_job SET stats_json=?, updated_at=? WHERE id=? AND COALESCE(stats_json,?)=? AND status IN ('planning','planned','running','failed')",
      [js(stats), nowStr(), job.id, '', job.stats_json ?? '']);
    if (!Number(cas?.changes ?? 0)) return false;
    if (dec.mode !== 'all') {
      const ids = [...dec.ids];
      const ph = ids.map(() => '?').join(',');
      const rr = await t.run(
        `UPDATE import_job_item SET status='declined', error=?, updated_at=?
         WHERE job_id = ? AND action = 'replace' AND status = 'pending'${ids.length ? ` AND (project_id IS NULL OR project_id NOT IN (${ph}))` : ''}`,
        [REASON_DECLINED, nowStr(), job.id, ...ids]);
      declined = Number(rr?.changes ?? 0);
      stats.declined_items = (stats.declined_items || 0) + declined;
      if (declined) await t.run('UPDATE import_job SET stats_json=?, updated_at=? WHERE id=?', [js(stats), nowStr(), job.id]);
    }
    return true;
  });
  if (!okCas) {
    const now = await db.get('SELECT stats_json FROM import_job WHERE id=?', [job.id]);
    const re = decisionOf(j(now?.stats_json, {}));
    throw conflict(re
      ? `本作业的同名文件处理方式刚被确认过（${OVERWRITE_MODE_LABEL[re.mode]}），不能重复确认或改换`
      : '作业状态刚被其他操作改动，请刷新后重试');
  }
  await auditJob(actorId, 'import.overwrite', job,
    { mode: dec.mode, ids: [...dec.ids], declined, will_replace: stats.will_replace ?? null });
  return { ...(await getImportJob(job.id)), overwrite: stats.file_overwrite, declined };
}

const advancingJobs = new Set();
export async function advanceImportJob(input = {}) {
  const key = clean(input.jobId, 64);
  if (!key) throw badRequest('缺少导入作业编号');
  if (advancingJobs.has(key)) throw conflict('该作业正在推进，请等待本次处理结束后再继续');
  advancingJobs.add(key);
  try { return await advanceImportJobUnsafe(input); }
  finally { advancingJobs.delete(key); }
}

async function advanceImportJobUnsafe({ jobId, limit = DEFAULT_BATCH, budgetMs = DEFAULT_BUDGET_MS, actorId, fileOverwrite }) {
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [clean(jobId, 64)]);
  if (!job) throw notFound('导入作业不存在');
  if (job.status === 'done' || job.status === 'cancelled') return { ...await getImportJob(jobId), finished: true };
  if (job.status === 'failed') throw conflict('该作业已失败，请先重试失败项或重新上传');
  if (await isBatchFrozen(job.batch_id)) throw conflict('本届次评审汇总已锁定，导入作业暂停推进；解锁后可继续');

  /* "确认并继续"就带在这里：先把决定落库（会把不覆盖的 replace 条目转成 declined），
     然后重新走一遍本函数读最新状态——决定与写入从此是两份数据，不存在"确认了但没生效"。 */
  if (fileOverwrite !== undefined && fileOverwrite !== null && String(fileOverwrite) !== '') {
    await setJobOverwrite({ jobId: job.id, fileOverwrite, actorId });
    return advanceImportJobUnsafe({ jobId: job.id, limit, budgetMs, actorId });
  }
  const stats = j(job.stats_json, {});
  const decision = decisionOf(stats);
  if (!decision) {
    const waiting = Number((await db.get(
      "SELECT COUNT(*) AS c FROM import_job_item WHERE job_id = ? AND action = 'replace' AND status IN ('pending','doing')", [job.id]))?.c || 0);
    if (waiting > 0) throw conflict(`这个包里有 ${waiting} 份文件与库中当前版内容不同，覆盖后不记录历史版本。`
      + '请先确认同名文件的处理方式（全部覆盖／保留当前版、只挂缺失的），再继续推进', { needs_overwrite_decision: waiting });
  }

  const n = Math.max(1, Math.min(MAX_BATCH, Number(limit) || DEFAULT_BATCH));
  /* 毫秒预算同样要夹紧：不夹的话客户端传 budget_ms=3600000 就能让单个请求一路写完整个包，
     而这段时间里 finish/cancel 一律 409——"单请求永不顶到网关上限"与"随时可中止"两个前提同时失效。 */
  const budget = Math.max(1000, Math.min(MAX_BUDGET_MS, Number(budgetMs) || DEFAULT_BUDGET_MS));
  const t0 = Date.now();
  const pending = await db.all(
    "SELECT * FROM import_job_item WHERE job_id = ? AND status = 'pending' ORDER BY ordinal LIMIT ?", [job.id, n]);
  if (!pending.length) {
    await db.run("UPDATE import_job SET status='planned', updated_at=? WHERE id=? AND status IN ('planned','running')", [nowStr(), job.id]);
    return { ...await getImportJob(job.id), processed: 0, finished: await allSettled(job.id) };
  }

  const storage = await getStorage();
  const zip = await openPackageFromStorage(storage, job.package_key);
  const sizeCheck = await batchSizeCheckOf(job.batch_id);
  let processed = 0, attached = 0, unchanged = 0, failed = 0, recheck = 0, replaced = 0, declined = 0;
  let cancelledMidway = false;
  try {
    for (const it of pending) {
      if (processed && Date.now() - t0 > budget) break;            // 时间预算：留足余量给响应回程
      /* H-04（交叉审查）：管理员可能在本轮推进的中途点了取消。取消会把作业置 cancelled、
         把未处理条目置 cancelled，但已经进入本次循环的在途请求原本会一路写下去——
         结果就是"界面显示已取消，材料版本还在增加"。所以每条认领之前复查一次作业状态，
         一旦不是 planned/running 立刻停手（正在写的这一条无法中断，但不会再往下写）。 */
      const live = await db.get('SELECT status FROM import_job WHERE id = ?', [job.id]);
      if (!live || !['planned', 'running'].includes(live.status)) {
        cancelledMidway = true;
        break;
      }
      const claimed = await db.run(
        "UPDATE import_job_item SET status='doing', attempts = attempts + 1, updated_at=? WHERE id=? AND status='pending'",
        [nowStr(), it.id]);
      if (!claimed || Number(claimed.changes) !== 1) continue;        // 被别的推进者认领走了，跳过
      processed += 1;
      try {
        if (!it.file_path) throw new Error('缺少包内文件路径');
        const mat = await ensureMaterial({ projectId: it.project_id, batchId: job.batch_id, kind: it.kind,
          name: KIND_NAME[it.kind], sort: sortOf(it.kind) });
        const buf = await zip.read(it.file_path);
        /* 落库前再核一次内容指纹：计划与推进之间可能隔着重启、别的批次导入或管理员手工上传，
           当时判定的"内容有变化"到此刻未必还成立。以当前版为准，一致就不新建版本。 */
        const cur = await db.get('SELECT id, ver_no, sha256, change_note FROM material_version WHERE material_id = ? AND is_current = 1', [mat.id]);
        const sha = await digestAsync(buf);
        const versionNote = importVersionNote(it, sha);
        /* 崩溃恢复：上次 addVersion 已提交，但条目仍是 doing。只有同一条目、同输入 SHA
           留下的当前版标记才能认领成功；当前版已被管理员换成别的文件时不复用历史结果。 */
        if (it.action !== 'replace' && it.sha256 === sha && cur?.change_note === versionNote) {
          /* 首次执行的手动重放仍按 unchanged 回报；已有尝试次数的才是崩溃/失败恢复。 */
          const recovering = Number(it.attempts || 0) > 0;
          await db.run(`UPDATE import_job_item SET status=?, sha256=?, version_id=?, ver_no=?, error=NULL, updated_at=? WHERE id=?`,
            [recovering ? 'done' : 'unchanged', cur.sha256, cur.id, cur.ver_no, nowStr(), it.id]);
          if (recovering) attached += 1; else unchanged += 1;
          continue;
        }
        if (cur && String(cur.sha256) === sha) {
          await db.run("UPDATE import_job_item SET status='unchanged', sha256=?, error=NULL, updated_at=? WHERE id=?",
            [sha, nowStr(), it.id]);
          unchanged += 1;
          continue;
        }
        /* 评审未开始的同名覆盖：就地替换当前版，不产生新版本行、不触发重评。
           走到这里说明管理员已经表过态；万一决定与条目状态被并发改动了，宁可退回 declined 也不瞎写。 */
        if (it.action === 'replace') {
          if (!shouldOverwrite(decision || { mode: 'none', ids: new Set() }, it.project_id)) {
            await db.run("UPDATE import_job_item SET status='declined', error=?, updated_at=? WHERE id=?",
              [REASON_DECLINED, nowStr(), it.id]);
            declined += 1;
            continue;
          }
          const v = await replaceCurrentVersion({
            projectId: it.project_id, materialId: mat.id, kind: it.kind, name: KIND_NAME[it.kind],
            buffer: buf, fileName: it.file_name, actorId: clean(actorId, 64) || job.created_by,
            note: `大文件分批导入覆盖（评审未开始，不记录历史版本）：来源文件夹「${it.folder || ''}」`,
            batchSizeCheck: sizeCheck,
          });
          replaced += 1;
          await db.run("UPDATE import_job_item SET status='replaced', sha256=?, version_id=?, ver_no=?, error=NULL, updated_at=? WHERE id=?",
            [v.sha256, v.version_id, v.ver_no, nowStr(), it.id]);
          continue;
        }
        const hasHistory = await db.get('SELECT 1 AS present FROM material_version WHERE material_id=? LIMIT 1', [mat.id]);
        /* 意图先落库：addVersion 提交后崩溃，doing 条目仍带着条目 ID 对应的输入 SHA。 */
        await db.run('UPDATE import_job_item SET sha256=?, updated_at=? WHERE id=?', [sha, nowStr(), it.id]);
        const v = await addVersion({
          projectId: it.project_id, materialId: mat.id, kind: it.kind, name: KIND_NAME[it.kind],
          buffer: buf, fileName: it.file_name, changeType: (cur || hasHistory) ? 'substantive' : 'initial',
          note: versionNote, actorId: clean(actorId, 64) || job.created_by,
          batchSizeCheck: sizeCheck,
        });
        recheck += (v.recheck && v.recheck.count) || 0;
        attached += 1;
        await db.run("UPDATE import_job_item SET status='done', sha256=?, version_id=?, ver_no=?, error=NULL, updated_at=? WHERE id=?",
          [v.sha256, v.version_id, v.ver_no, nowStr(), it.id]);
      } catch (e) {
        const msg = String(e.message || e).slice(0, 480);
        /* H-04R：取消会先把包删掉、把条目置 cancelled，在途读取因此失败。
           这种失败不是"这条有问题"，不能把条目写回 pending/failed（那等于让取消失效），
           也不该计入 failed。判据是作业此刻的状态。 */
        const liveStatus = (await db.get('SELECT status FROM import_job WHERE id = ?', [job.id]))?.status;
        if (liveStatus === 'cancelled') {
          await db.run("UPDATE import_job_item SET status='cancelled', error=?, updated_at=? WHERE id=?", [msg, nowStr(), it.id]);
          continue;
        }
        failed += 1;
        await db.run("UPDATE import_job_item SET status=CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END, error=?, updated_at=? WHERE id=?",
          [ITEM_MAX_ATTEMPTS, msg, nowStr(), it.id]);
      }
    }
  } finally {
    await zip.close().catch(() => {});
  }

  /* 与 allSettled()/progress.items_settled 共用同一份六态清单：
     只数 done/replaced/unchanged 会让 skipped/kept/declined 在推进后从 done_items 里消失，
     同一作业出现"库里 8 条、progress 10 条"两个互相矛盾的进度。
     M-6：计数与"是否全部落定"也要放进同一个事务——留在事务外时，两个推进者交错
     会让后一个拿入口时的旧读数把前一个刚写好的 done_items 覆盖回去；
     事务串行化后写进去的就是当前真实值。 */
  const settledPh = SETTLED_STATUS.map(() => '?').join(',');
  let doneItems = 0, failedItems = 0, settledNow = false;
  await db.tx(async t => {
    const counts = await t.get(
      `SELECT SUM(CASE WHEN status IN (${settledPh}) THEN 1 ELSE 0 END) AS settled,
              SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS bad,
              SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS attached,
              SUM(CASE WHEN status = 'replaced' THEN 1 ELSE 0 END) AS replaced,
              SUM(CASE WHEN status = 'declined' THEN 1 ELSE 0 END) AS declined
       FROM import_job_item WHERE job_id = ?`, [...SETTLED_STATUS, job.id]);
    const left = await t.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id = ? AND status IN ('pending','doing')", [job.id]);
    doneItems = Number(counts?.settled || 0);
    failedItems = Number(counts?.bad || 0);
    settledNow = Number(left?.c || 0) === 0;
    /* 批次统计写回 stats_json：SQLite 不用 JSON_SET，统一读改写，并且必须放在同一事务里——
       两个管理员同时推进时，后一个要读到前一个写好的 totals，
       而不是拿入口那份过时快照覆盖，把上一批的计数丢掉。
       totals 三大项直接从 import_job_item 聚合，与上面的 counts、finishImportJob 口径一致。 */
    const cur = await t.get('SELECT stats_json FROM import_job WHERE id = ?', [job.id]);
    const statsNow = j(cur?.stats_json, {});
    statsNow.last_batch = { limit: n, processed, attached, replaced, declined, failed, elapsed_ms: Date.now() - t0, budget_ms: budget };
    statsNow.totals = {
      attached: Number(counts?.attached || 0),
      replaced: Number(counts?.replaced || 0),
      declined: Number(counts?.declined || 0),
      recheck: (statsNow.totals?.recheck || 0) + recheck,
    };
    /* H-04 续：中途被取消时**不能**把状态写回 planned/running——那等于把管理员的取消吃掉了。
       统计与计数照常落库（已经处理过的条目要留痕），只是 status 不再由本轮推进决定。 */
    /* H-04R（复审）：只在"每条开始前"检查取消还不够——取消若正好发生在**最后一条**处理期间，
       循环会自然结束、cancelledMidway 仍为 false，末尾这一步就把 cancelled 写回 planned/running 了。
       所以在事务里重读一次作业状态，只要已经不是本段允许的状态，就只写计数、不动 status。 */
    const liveNow = await t.get('SELECT status FROM import_job WHERE id = ?', [job.id]);
    const stillOurs = !cancelledMidway && !!liveNow && ['planned', 'running'].includes(liveNow.status);
    if (!stillOurs) {
      await t.run('UPDATE import_job SET done_items=?, failed_items=?, stats_json=?, updated_at=? WHERE id=?',
        [doneItems, failedItems, js(statsNow), nowStr(), job.id]);
    } else {
      await t.run('UPDATE import_job SET status=?, done_items=?, failed_items=?, stats_json=?, updated_at=? WHERE id=?',
        [settledNow ? 'planned' : 'running', doneItems, failedItems, js(statsNow), nowStr(), job.id]);
    }
  });

  return { ...(await getImportJob(job.id)), processed, attached, replaced, declined, unchanged, failed, recheck,
    cancelled: cancelledMidway, elapsed_ms: Date.now() - t0, finished: settledNow && failedItems === 0 };
}

async function allSettled(jobId) {
  const left = await db.get(
    "SELECT COUNT(*) AS c FROM import_job_item WHERE job_id = ? AND status IN ('pending','doing')", [jobId]);
  return Number(left?.c || 0) === 0;
}

/** 失败项回到待处理（未超过重试上限的才会回队） */
export async function retryFailedItems({ jobId, actorId }) {
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [clean(jobId, 64)]);
  if (!job) throw notFound('导入作业不存在');
  if (await isBatchFrozen(job.batch_id)) throw conflict('本届次汇总已锁定，不能继续导入');
  /* M-09（交叉审查）：已取消/已完成的作业不能靠"重试失败项"复活——取消时 failed 条目并不会
     变成 cancelled，一条重试就能把它们改回 pending 并把作业置回 running，界面与实际就矛盾了。 */
  if (!['planned', 'running', 'failed'].includes(job.status)) {
    throw conflict(`该作业当前状态为「${job.status}」，不能重试失败项；请重新上传或另起作业`);
  }
  /* M-09R（复审）：状态检查、条目回队、作业置 running 若是三次独立写，取消可以插在中间——
     重试读到 running 之后取消写入 cancelled，随后重试仍把条目改回 pending 并恢复 running。
     这里放进一个事务，并且都用条件 UPDATE 断言作业仍处于允许状态。 */
  let requeued = 0;
  let still = 0;
  await db.tx(async t => {
    const live = await t.get('SELECT status FROM import_job WHERE id = ?', [job.id]);
    if (!live || !['planned', 'running', 'failed'].includes(live.status)) {
      throw conflict(`该作业当前状态为「${live?.status || '未知'}」，不能重试失败项；请重新上传或另起作业`);
    }
    const r = await t.run(
      "UPDATE import_job_item SET status='pending', updated_at=? WHERE job_id=? AND status='failed' AND attempts < ?",
      [nowStr(), job.id, ITEM_MAX_ATTEMPTS]);
    requeued = Number(r?.changes || 0);
    /* N-04（交叉审查）：一条都没回队时不要置 running——那会把已全部落定的作业显示成"进行中"，
       界面上看着还有事要做，其实要等下一次推进才会回到 planned。 */
    if (requeued > 0) {
      await t.run("UPDATE import_job SET status='running', updated_at=? WHERE id=? AND status IN ('planned','running','failed')",
        [nowStr(), job.id]);
    }
    still = Number((await t.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status='failed'", [job.id]))?.c || 0);
  });
  await auditJob(actorId, 'import.job_retry', job, { requeued, still_failed: still });
  return getImportJob(job.id);
}

/** 收尾：核对完成度、给出与派发前校验衔接的结论、清理暂存包 */
export async function finishImportJob(input) {
  const id = clean(input.jobId, 64);
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [id]);
  if (!job) throw notFound('导入作业不存在');
  if (job.status === 'done') return { ...(await getImportJob(id)), finished: true };
  if (advancingJobs.has(id)) throw conflict('该作业正在推进，请等待本次处理结束后再收尾');
  advancingJobs.add(id);
  try { return await finishImportJobUnsafe(input); }
  finally { advancingJobs.delete(id); }
}

async function finishImportJobUnsafe({ jobId, actorId, keepPackage = false }) {
  const id = clean(jobId, 64);
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [id]);
  if (!job) throw notFound('导入作业不存在');
  await db.tx(async t => {
    const live = await t.get('SELECT status FROM import_job WHERE id = ?', [id]);
    if (live?.status === 'done') return;
    if (live?.status === 'cancelled') throw conflict('作业已取消，不能收尾');
    if (!['planned', 'running', 'failed'].includes(live?.status)) throw conflict(`作业当前状态为「${live?.status || '未知'}」，不能收尾`);
    const left = await t.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status IN ('pending','doing')", [id]);
    const bad = await t.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status='failed'", [id]);
    if (Number(left?.c || 0) > 0) {
      const undecided = Number((await t.get(
        "SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND action='replace' AND status IN ('pending','doing')", [id]))?.c || 0);
      throw conflict(`还有 ${left.c} 项未处理完${undecided ? `（其中 ${undecided} 项是等你确认覆盖方式的同名文件）` : ''}，先继续推进或取消作业`);
    }
    if (Number(bad?.c || 0) > 0) throw conflict(`有 ${bad.c} 项失败，请先重试失败项或取消作业`);
  });
  const stats = j(job.stats_json, {});
  /* 收尾把"到底动了哪些、哪些没动"算成一份结论：覆盖不记历史版本，过了这一步就再也问不出
     当时库里放的是哪一份，所以这份结论必须进留痕。 */
  const tally = await db.all(
    'SELECT status, action, COUNT(*) AS c FROM import_job_item WHERE job_id = ? GROUP BY status, action', [job.id]);
  const written = { attached: 0, replaced: 0, unchanged: 0 };
  const untouched = { kept: 0, declined: 0, skipped: 0 };
  for (const t of tally) {
    const c = Number(t.c || 0);
    if (t.status === 'done') written.attached += c;
    else if (t.status === 'replaced') written.replaced += c;
    else if (t.status === 'unchanged') written.unchanged += c;
    else if (t.status === 'kept') untouched.kept += c;
    else if (t.status === 'declined') untouched.declined += c;
    else if (t.status === 'skipped') untouched.skipped += c;
  }
  const readiness = await projectReadiness(job.batch_id).catch(() => null);
  const packageKey = !keepPackage ? (job.package_key || (job.upload_id ? `uploads/${job.upload_id}/package.zip` : null)) : null;
  let freed = 0;
  if (packageKey) {
    try { freed = await removeImportPackage(packageKey); }
    catch (e) {
      const message = packageCleanupError(e);
      /* 删除失败保留原活动状态、引用和零释放记账；下一次 finish 会重新删除，GC 也不会误删可重试作业的包。 */
      await db.run("UPDATE import_job SET error=?, stats_json=?, updated_at=? WHERE id=? AND status IN ('planned','running','failed')",
        [message, js({ ...stats, freed_bytes: 0, written, untouched, package_cleanup_error: message }), nowStr(), id]);
      throw new ApiError(409, 'IMPORT_PACKAGE_CLEANUP_FAILED', message);
    }
  }
  const finalStats = { ...stats, freed_bytes: freed, written, untouched };
  delete finalStats.package_cleanup_error;
  await db.tx(async t => {
    const live = await t.get('SELECT status FROM import_job WHERE id = ?', [id]);
    if (live?.status === 'done') return;
    if (live?.status === 'cancelled') throw conflict('作业已取消，不能收尾');
    if (!['planned', 'running', 'failed'].includes(live?.status)) throw conflict(`作业当前状态为「${live?.status || '未知'}」，不能收尾`);
    const done = await t.run("UPDATE import_job SET status='done', finished_at=?, error=NULL, updated_at=?, stats_json=? WHERE id=? AND status IN ('planned','running','failed')",
      [nowStr(), nowStr(), js(finalStats), id]);
    if (Number(done?.changes || 0) !== 1) throw conflict('作业状态刚被其他操作改动，请刷新后重试');
    if (!keepPackage) {
      if (job.upload_id) await t.run("UPDATE upload_session SET status='consumed', updated_at=? WHERE id=?", [nowStr(), job.upload_id]);
      /* 包已确认删除，才断开作业引用；否则 upload GC 会因引用一直排除它。 */
      await t.run('UPDATE import_job SET package_key=NULL, upload_id=NULL WHERE id=?', [id]);
    }
  });
  /* N-03（交叉审查）：total_items 记的是"待推进条数"（4 处界面/回归依赖这个语义），
     收尾审计却直接拿它当"本次处理了多少份材料"，含大量"内容一致"条目的包会明显低估。
     留痕改用条目总数为 items，待推进数另记 items_pending，两个口径都留得下。 */
  const itemTotal = Number((await db.get('SELECT COUNT(*) AS c FROM import_job_item WHERE job_id = ?', [job.id]))?.c || 0);
  await auditJob(actorId, 'import.finish', job, {
    items: itemTotal, items_pending: Number(job.total_items || 0), freed_bytes: freed, ready: readiness?.ok ?? null,
    written, untouched, overwrite_mode: stats.file_overwrite?.mode ?? null,
  });
  return { ...(await getImportJob(job.id)), freed_bytes: freed, written, untouched,
    readiness: readiness ? { ok: readiness.ok, blocking: readiness.blocking } : null };
}

export async function cancelImportJob({ jobId, actorId, reason }) {
  const id = clean(jobId, 64);
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [id]);
  if (!job) throw notFound('导入作业不存在');
  if (job.status === 'done') throw conflict('作业已完成，不能取消；如需回退请从材料版本历史处理');
  /* 取消已落定但包清理失败时，重复取消就是清理重试入口；引用必须保留到确认删除。 */
  if (job.status === 'cancelled' && !job.package_key && !job.upload_id) return getImportJob(id);
  if (advancingJobs.has(id)) throw conflict('该作业正在推进，请等待本次处理结束后再取消');
  const cancelReason = clean(reason, 480) || (job.status === 'cancelled' ? j(job.stats_json, {}).cancel_reason : null) || '管理员取消';
  if (job.status !== 'cancelled') {
    await db.tx(async t => {
      if (advancingJobs.has(id)) throw conflict('该作业刚被开始推进，请等待本次处理结束后再取消');
      const live = await t.get('SELECT status FROM import_job WHERE id = ?', [id]);
      if (live?.status === 'done') throw conflict('作业已完成，不能取消；如需回退请从材料版本历史处理');
      if (live?.status === 'cancelled') return;
      const claimed = await t.run("UPDATE import_job SET status='cancelled', error=?, finished_at=?, updated_at=? WHERE id=? AND status NOT IN ('done','cancelled')",
        [cancelReason, nowStr(), nowStr(), id]);
      if (Number(claimed?.changes || 0) !== 1) throw conflict('作业状态刚被其他操作改动，请刷新后重试');
      await t.run("UPDATE import_job_item SET status=CASE WHEN status='pending' OR status='doing' THEN 'cancelled' ELSE status END, updated_at=? WHERE job_id=?",
        [nowStr(), id]);
    });
  }
  const packageKey = job.package_key || (job.upload_id ? `uploads/${job.upload_id}/package.zip` : null);
  let freed = 0;
  if (packageKey) {
    try { freed = await removeImportPackage(packageKey); }
    catch (e) {
      const message = packageCleanupError(e);
      const stats = j(job.stats_json, {});
      await db.run("UPDATE import_job SET error=?, stats_json=?, updated_at=? WHERE id=? AND status='cancelled'",
        [message, js({ ...stats, freed_bytes: 0, package_cleanup_error: message, cancel_reason: cancelReason }), nowStr(), id]);
      throw new ApiError(409, 'IMPORT_PACKAGE_CLEANUP_FAILED', message);
    }
  }
  const stats = j(job.stats_json, {});
  const finalStats = { ...stats, freed_bytes: freed, cancel_reason: cancelReason };
  delete finalStats.package_cleanup_error;
  await db.run("UPDATE import_job SET error=?, package_key=NULL, upload_id=NULL, stats_json=?, updated_at=? WHERE id=? AND status='cancelled'",
    [cancelReason, js(finalStats), nowStr(), id]);
  if (job.upload_id) await db.run("UPDATE upload_session SET status='cancelled', updated_at=? WHERE id=?", [nowStr(), job.upload_id]);
  await auditJob(actorId, 'import.cancel', job, { freed_bytes: freed, reason: cancelReason });
  return { ...(await getImportJob(job.id)), freed_bytes: freed };
}

export async function getImportJob(jobId) {
  const job = await db.get('SELECT * FROM import_job WHERE id = ?', [clean(jobId, 64)]);
  if (!job) throw notFound('导入作业不存在');
  const items = await db.all(
    `SELECT status, action, COUNT(*) AS c FROM import_job_item WHERE job_id = ? GROUP BY status, action`, [job.id]);
  const failing = await db.all(
    `SELECT ordinal, recommend_seq, title, kind, file_name, status, attempts, error
     FROM import_job_item WHERE job_id = ? AND (status='failed' OR attempts > 0) ORDER BY ordinal LIMIT 50`, [job.id]);
  const stats = j(job.stats_json, {});
  const byStatus = {};
  for (const i of items) byStatus[i.status] = (byStatus[i.status] || 0) + Number(i.c);
  const total = Object.values(byStatus).reduce((a, b) => a + b, 0);
  const settled = SETTLED_STATUS.reduce((n, s) => n + (byStatus[s] || 0), 0);
  const ph = SETTLED_STATUS.map(() => '?').join(',');
  const bytesDone = await db.get(
    `SELECT COALESCE(SUM(size_bytes),0) AS s FROM import_job_item WHERE job_id=? AND status IN (${ph})`,
    [job.id, ...SETTLED_STATUS]);
  /* 还没表态的覆盖条目单独报数：界面靠它决定"继续推进"按钮是不是该换成"先确认覆盖方式"。
     已经表过态的作业一律报 0——剩下的 replace 条目是"等着被写入"，不是"等着被确认"，两回事。 */
  const waiting = stats.file_overwrite ? 0 : Number((await db.get(
    "SELECT COUNT(*) AS c FROM import_job_item WHERE job_id = ? AND action = 'replace' AND status IN ('pending','doing')", [job.id]))?.c || 0);
  return {
    id: job.id, batch_id: job.batch_id, upload_id: job.upload_id, mode: job.mode, status: job.status,
    file_name: job.file_name, package_bytes: Number(job.package_bytes || 0),
    total_items: Number(job.total_items || 0), done_items: Number(job.done_items || 0), failed_items: Number(job.failed_items || 0),
    progress: { items_total: total, items_settled: settled, percent: total ? Math.round(settled * 1000 / total) / 10 : 0,
      bytes_settled: Number(bytesDone?.s || 0) },
    by_status: byStatus,
    needs_overwrite_decision: waiting,
    overwrite: stats.file_overwrite ? { ...stats.file_overwrite, mode_label: OVERWRITE_MODE_LABEL[stats.file_overwrite.mode] } : null,
    stats,
    failing,
    created_at: job.created_at, updated_at: job.updated_at, finished_at: job.finished_at, error: job.error,
  };
}

/** 作业条目清单（分页 + 按状态过滤）：确认前给管理员看清"这次到底动哪些评审对象的材料"，失败后给可定位的清单 */
export async function listJobItems(jobId, { status = '', page = 1, size = 20 } = {}) {
  const job = await db.get('SELECT id FROM import_job WHERE id = ?', [clean(jobId, 64)]);
  if (!job) throw notFound('导入作业不存在');
  const where = ['job_id = ?'];
  const args = [job.id];
  if (status && status !== 'all') { where.push('status = ?'); args.push(clean(status, 20)); }
  const base = `FROM import_job_item WHERE ${where.join(' AND ')}`;
  const total = Number((await db.get(`SELECT COUNT(*) AS c ${base}`, args))?.c || 0);
  const n = Math.max(1, Math.min(200, Number(size) || 20));
  /* 页码必须落在安全整数里：SQLite 对 LIMIT ? OFFSET ? 传 1e21 会抛 "datatype mismatch"，
     表现为带编号的 500；/api 里别的分页（http.mjs 的 pageOf）同样输入回的是 400，两处口径要一致。 */
  const pageNum = Math.max(1, Number.isFinite(Number(page)) ? Math.floor(Number(page)) : 1);
  const offset = (pageNum - 1) * n;
  if (!Number.isSafeInteger(offset)) throw badRequest('页码过大，请缩小页码后重试');
  const rows = await db.all(
    `SELECT ordinal, project_id, recommend_seq, title, folder, kind, file_path, file_name, size_bytes,
            action, status, attempts, error, version_id, ver_no, updated_at ${base}
     ORDER BY ordinal LIMIT ? OFFSET ?`, [...args, n, offset]);
  return { items: rows, total, page: pageNum, size: n,
    statuses: await db.all('SELECT status, COUNT(*) AS c FROM import_job_item WHERE job_id = ? GROUP BY status', [job.id]) };
}

export async function listImportJobs(batchId) {
  const rows = await db.all(
    `SELECT id FROM import_job WHERE batch_id = ? ORDER BY created_at DESC LIMIT 20`, [clean(batchId, 64)]);
  const out = [];
  for (const r of rows) { try { out.push(await getImportJob(r.id)); } catch { /* 单条异常不影响清单 */ } }
  return { jobs: out };
}

/**
 * 推进者掉线的兜底：客户端每批之间会刷新 updated_at；长时间没有推进就把 doing 卡在中间的行退回待处理，
 * 作业本身仍可继续（不需要重传包）。
 */
export async function reviveStalledJobs(minuteThreshold = 30, batchId = null) {
  const cutoff = addMinutes(nowStr(), -minuteThreshold);
  /* 列表接口只回收自己已鉴权的届次；启动恢复不传 batchId，仍保持全局回收。 */
  const scopedBatchId = clean(batchId, 64) || null;
  const scopeSql = scopedBatchId ? ' AND batch_id = ?' : '';
  const itemScopeSql = scopedBatchId ? ' AND job_id IN (SELECT id FROM import_job WHERE batch_id = ?)' : '';
  const scopeArgs = scopedBatchId ? [scopedBatchId] : [];
  await db.run(
    `UPDATE import_job_item SET status='pending', updated_at=? WHERE status='doing' AND updated_at < ?${itemScopeSql}`,
    [nowStr(), cutoff, ...scopeArgs]);
  /* 计划阶段中断的作业（进程在 plan 的事务提交前被砍）不能永远停在 planning：
     否则"这个包已发起作业"的检查会一直挡着管理员重建。标 failed 保留失败记录，
     但不再占用 upload_id，重新发起即可；running 的超龄作业仍按原来回到 planned 续推。 */
  const stalledPlanning = await db.all(
    `SELECT id FROM import_job WHERE status='planning' AND updated_at < ?${scopeSql}`, [cutoff, ...scopeArgs]);
  for (const r of stalledPlanning) {
    await db.run("UPDATE import_job SET status='failed', error=?, updated_at=? WHERE id=?",
      ['计划材料包时作业被中断（服务重启或进程退出），请重新发起导入', nowStr(), r.id]);
  }
  const rows = await db.all(
    `SELECT id FROM import_job WHERE status='running' AND updated_at < ?${scopeSql}`, [cutoff, ...scopeArgs]);
  for (const r of rows) await db.run("UPDATE import_job SET status='planned', updated_at=? WHERE id=?", [nowStr(), r.id]);
  return { revived_jobs: rows.length, failed_planning_jobs: stalledPlanning.length };
}

async function auditJob(actorId, action, job, detail) {
  const acc = actorId ? await db.get('SELECT id, role FROM account WHERE id = ?', [actorId]) : null;
  await db.run(
    `INSERT INTO audit_log (id, batch_id, actor_id, actor_role, action, object_type, object_id, object_label, detail_json, ip, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [newId(), job.batch_id, actorId || null, acc?.role || 'system', action, 'import_job', job.id, job.file_name || '',
      js(detail), '', nowStr()]);
}

/** 前端据此决定"小包走一次请求、大包走分片续传"，并把分片大小与重试上限摆到界面上 */
export const IMPORT_JOB_LIMITS = {
  defaultBatch: DEFAULT_BATCH, maxBatch: MAX_BATCH, maxAttempts: ITEM_MAX_ATTEMPTS, budgetMs: DEFAULT_BUDGET_MS,
  chunkMaxBytes: config.upload.chunkMaxBytes,
  chunkMinBytes: 64 * 1024,
  packageMaxBytes: config.upload.packageMaxBytes,
  /* 这是"包类一次请求"的上限，不是单文件上限：前端据此决定小包走一次请求、大包走分片续传。
     单个主材料可以到 300MB（届次参数 material_max_mb），但整包超过 50MB 就该改走流式通道。 */
  singleUploadMaxBytes: config.upload.packageDirectMaxBytes,
  sessionTtlHours: config.upload.sessionTtlHours,
};
