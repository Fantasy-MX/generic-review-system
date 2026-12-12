import { db } from './index.mjs';
import { nowStr } from '../lib/util.mjs';
import { applyScoringDefaults } from '../services/template.mjs';

/**
 * 数据迁移登记表：一次性数据升级的唯一入口。
 *
 * 为什么要有这一层（而不是继续往 bootstrap 里加函数）：
 * 系统一边评审一边小步改，难免出现"这个字段以前存 A 口径、现在存 B 口径"这类要把老数据搬一搬的改动。
 * 放在启动流程里裸跑，每次重启都跑一遍，跑到第 N 遍就可能把管理员后来手工改的值又冲掉；
 * 手工记得"这版之后就不用再跑了"则一定会忘。登记表现在账上：跑过的记一行，下次启动直接跳过。
 *
 * 约定（写进 docs/05-开发与质量.md，改库结构的人照这个来）：
 *   1. 加一条升级 = 在 DATA_MIGRATIONS 末尾追加一个 { id, title, run }，id 用语义化短标识且永不复用；
 *   2. run 只处理"从上一版数据形态到这一版"，写完就结束，不要在里面判断当前版本号；
 *   3. 已经上线的条目不得修改。要改口径就再加一条新 id；
 *   4. 结构层面的加表加列仍走 schema.sqlite.sql + db/index.mjs 的幂等补列，这里只管数据。
 *
 * 多实例安全：云托管可能同时起多个容器，登记用 INSERT 抢主键——
 * 抢到的那个实例执行，其余实例看到主键冲突直接跳过，同一条升级不会跑两遍。
 * 执行中途失败会把登记行删掉，下一次启动重试（宁可重跑一次幂等升级，也不要留一条"记了却没跑完"的账）。
 */
export const DATA_MIGRATIONS = [
  {
    id: '2026-09.summary-default-strategy',
    title: '默认汇总口径由「去最高最低后平均」改为「全部取平均」',
    /**
     * 只认老预设的指纹（drop_high_low + 去 1 高 1 低），即建届次后从未改动过的；
     * 管理员手工配过任何其他组合（如去 2 高 2 低）一律不动，避免覆盖真实配置。
     */
    run: async () => {
      const hits = await db.all(
        `SELECT b.id, b.code FROM batch b
          WHERE EXISTS (SELECT 1 FROM batch_param p WHERE p.batch_id = b.id AND p.param_key = 'summary_strategy' AND p.param_value = 'drop_high_low')
            AND EXISTS (SELECT 1 FROM batch_param p WHERE p.batch_id = b.id AND p.param_key = 'summary_drop_high' AND p.param_value = '1')
            AND EXISTS (SELECT 1 FROM batch_param p WHERE p.batch_id = b.id AND p.param_key = 'summary_drop_low' AND p.param_value = '1')`);
      for (const b of hits) {
        await db.run("UPDATE batch_param SET param_value = 'plain_avg' WHERE batch_id = ? AND param_key = 'summary_strategy'", [b.id]);
        await db.run("UPDATE batch_param SET param_value = '0' WHERE batch_id = ? AND param_key IN ('summary_drop_high','summary_drop_low')", [b.id]);
      }
      return { batches: hits.map(h => h.code) };
    },
  },
  {
    id: '2026-10.scoring-defaults-per-batch',
    title: '各届次评分表写入标准骨架：分档连续覆盖 0~满分，区分度规则极差下限 10 分',
    /**
     * 需求确认"已有届次全部按新默认覆盖"，所以这里不挑指纹、一律重写每个届次自己的分档与区分度规则。
     * 覆盖范围只到"当前在用与尚未启用的模板"（draft/active）：archived 模板可能正被历史评分单引用，
     * 改掉等于把当年专家看到的档位说明改了，留痕与导出都会对不上，因此不动。
     * 每个模板单独成事务：中途失败也不会留下"档位写了一半"的表；applyScoringDefaults 幂等，可安全重试。
     */
    run: async () => {
      const tpls = await db.all(
        "SELECT t.id, t.batch_id, t.total_score, t.status, b.code AS batch_code FROM score_template t JOIN batch b ON b.id = t.batch_id WHERE t.status <> 'archived' ORDER BY t.batch_id, t.created_at");
      const changed = [];
      for (const t of tpls) {
        let res = null;
        await db.tx(async tx => { res = await applyScoringDefaults(t.id, tx); });
        if (!res) continue;
        const beforeSpread = (res.before.rules || []).find(r => r.rule_key === 'min_spread')?.threshold ?? null;
        changed.push({ batch: t.batch_code, template: t.id, bands_before: (res.before.bands || []).length, spread_before: beforeSpread, spread_after: 10 });
      }
      if (changed.length) console.log(`[migrate] 评分表默认骨架已覆盖 ${changed.length} 张模板：${changed.map(c => c.batch).join('、')}`);
      return { templates: changed.length, detail: changed.slice(0, 20) };
    },
  },
  {
    id: '2026-10.backup-seq-and-keep-3',
    title: '备份补上入库顺序号，并把仍是旧默认（14 份）的保留份数改为 3 份',
    /**
     * 两件事都是"新默认要能落到已有库上"：
     *   1) seq_no 是新列，老行一律 0。按 (created_at, id) 给已有备份从旧到新补号，
     *      补完之后"最近 keep 份"才是确定的；不补的话老行之间仍靠随机 id 排（只在同一秒内才影响）。
     *   2) backup_plan 是单行配置，老库里已经存着上线时的默认 14。只把**恰好等于旧默认 14** 的那一行
     *      改成 3——管理员手工选过 5/10/30 的都原样保留，这条迁移不能把别人的真实选择冲掉。
     */
    run: async () => {
      /* 从当前最大值续号，且整段包进事务：迁移中途失败后重跑时，不能把剩余行又从 1 编起，
         否则同一批备份里会出现重复 seq_no，保留策略按号排序会删错份。 */
      let sequenced = 0, keepReset = 0, maxSeq = 0;
      await db.tx(async t => {
        let n = Number((await t.get('SELECT COALESCE(MAX(seq_no), 0) m FROM backup_record', []))?.m || 0);
        const rows = await t.all(
          'SELECT id FROM backup_record WHERE COALESCE(seq_no, 0) = 0 ORDER BY created_at ASC, id ASC', []);
        for (const r of rows) {
          n += 1;
          await t.run('UPDATE backup_record SET seq_no = ? WHERE id = ?', [n, r.id]);
        }
        sequenced = rows.length;
        const plan = await t.get('SELECT id, keep FROM backup_plan WHERE keep = 14', []);
        if (plan) { await t.run('UPDATE backup_plan SET keep = 3 WHERE id = ? AND keep = 14', [plan.id]); keepReset = 1; }
        maxSeq = n;
      });
      return { sequenced, next_seq_floor: maxSeq, keep_reset: keepReset };
    },
  },
  {
    id: '2026-10.review-time-space-form',
    title: '把届次的开始/截止时间统一成与 nowStr() 同族的空格形态',
    /**
     * 界面上的 datetime-local 控件交来的是 `2026-11-20T18:00`，而全系统的"现在"是
     * `2026-11-20 18:00:00`。字符串比较时第 11 位 `' '`(0x20) < `'T'`(0x54)，
     * 于是**只要日期相同，任何时刻都"还没到截止"**——截止当天草稿/提交/撤回三道闸整天失效、
     * 逾期标记与逾期分策略同时失灵。写入侧已统一，这里把存量行也换过来，
     * 否则老届次仍带着 'T' 落库值，改一处比较点就漏一处。
     */
    run: async () => {
      const rows = await db.all("SELECT id, review_start, review_end FROM batch WHERE review_start LIKE '%T%' OR review_end LIKE '%T%'", []);
      for (const r of rows) {
        await db.run('UPDATE batch SET review_start = REPLACE(review_start, ?, ?), review_end = REPLACE(review_end, ?, ?) WHERE id = ?',
          ['T', ' ', 'T', ' ', r.id]);
      }
      if (rows.length) console.log(`[migrate] 届次时间形态已统一：${rows.length} 个届次`);
      return { batches: rows.length, ids: rows.map(r => r.id).slice(0, 10) };
    },
  },
  {
    id: '2026-10.drop-project-note',
    title: '删除 project_note（推荐单位意见）：连表带接口一并撤下，该项只在主材料 PDF 里读',
    /**
     * 这张表历史上被两条导入通道各建一排**空占位行**（演示库 9 行的 opinion 全是空串），
     * 管理端与专家端都没有读写它的入口——留着它的代价是实的：删评审对象要在级联清单里多带一张表、
     * 每次导入都要多插一行、备份清单里多一项，而收益是零。
     * 「推荐单位意见」本来就是主材料里的一节（需求 §3.2），读 PDF 即可，系统再存一份就要负责同步。
     *
     * 一句话留给日后回退：回退到本次升级**之前**打的备份时，这张表会随旧库一起回来；
     * 届时的代码已不引用它，它就是一张空表，不影响任何判定（登记表按 id 记账，DROP 不会重跑）。
     */
    run: async () => {
      const before = await db.get('SELECT COUNT(*) AS c FROM project_note').catch(() => null);
      await db.run('DROP TABLE IF EXISTS project_note');
      return { rows_removed: Number(before?.c || 0) };
    },
  },
  {
    id: '2026-10.backup-data-only-by-default',
    title: '每日备份默认不含材料：把仍停在旧出厂默认（含材料）的备份计划改回「仅数据库」',
    /**
     * 需求方 2026-10-20 定的口径：**只备系统产生的数据**，用户上传的 PDF 材料默认不进每日备份。
     * 理由不是"省空间"这么简单——单机形态下库、材料、备份仓在**同一块盘**上，
     * 把几百 MB 的材料每天复制三份只会把盘写满，而盘满会让**写库、上传、备份同时失败**；
     * 同盘的多份副本在最坏情况（磁盘故障 / 误删 / 勒索）里一起没，等于没备。
     * 材料的保护改由平台级手段承担：轻量服务器快照，或对 `storage/` 目录单独同步。
     *
     * 为什么这里要动已有库：`backup_plan` 是单行配置，旧出厂默认是"含材料 = 1"，
     * 每个历史库里那一行都是出厂值——只改代码默认值会让已有部署继续每天复制材料，
     * 而这条恰恰是"默认值决定实际行为"的配置。**此后管理员在界面勾回「含材料」就是显式选择**：
     * 登记表按 id 记账，本迁移不会重跑覆盖它。
     */
    run: async () => {
      const row = await db.get("SELECT id, updated_at FROM backup_plan WHERE id = 'single' AND include_materials = 1");
      if (!row) return { reset: 0, note: '没有停在旧默认的备份计划行' };
      await db.run("UPDATE backup_plan SET include_materials = 0 WHERE id = 'single' AND include_materials = 1");
      console.log('[migrate] 每日备份已改为「仅数据库」（需求方 2026-10-20 定）：'
        + `原计划含材料（上次修改 ${row.updated_at || '—'}）。材料请改用服务器快照或单独同步 storage/ 目录；`
        + '要把材料一起备，在「运维 → 备份与恢复」勾回「含材料」，并同时抬大 BACKUP_MAX_TOTAL_GB。');
      return { reset: 1, previous_updated_at: row.updated_at || null };
    },
  },
  {
    id: '2026-11.group-seq-backfill',
    title: '为已分组评审对象回填组内序号：每组按原始序号与入库先后编 1..N',
    /**
     * 新增「组内序号」后，存量已归组评审对象没有 ordinal。这里只为**空值**补号，
     * 已经由管理员排过序的行（非空）一律不动；未分组的评审对象没有 link 行，自然没有组内序号。
     */
    run: async () => {
      const groups = await db.all('SELECT DISTINCT group_id FROM project_group_link');
      let rows = 0;
      for (const g of groups) {
        const list = await db.all(
          `SELECT l.id FROM project_group_link l JOIN project p ON p.id = l.project_id
            WHERE l.group_id = ? AND l.ordinal IS NULL
            ORDER BY p.recommend_seq, p.id`, [g.group_id]);
        if (!list.length) continue;
        /* 取一次本组当前最大号，循环里本地递增：原来每行都 SELECT MAX 一次，300 项的组就是 300 次查询 */
        const maxRow = await db.get('SELECT COALESCE(MAX(ordinal), 0) AS m FROM project_group_link WHERE group_id = ?', [g.group_id]);
        let next = Number(maxRow?.m || 0);
        for (const row of list) {
          next += 1;
          await db.run('UPDATE project_group_link SET ordinal = ? WHERE id = ?', [next, row.id]);
          rows += 1;
        }
      }
      return { groups: groups.length, rows };
    },
  },
  {
    id: '2026-11.group-order-backfill',
    title: '为已有评审组回填组顺序：每届次按建组先后编 1..N（此后由管理员在「建组并归组」里拖动调整）',
    /**
     * `review_group.ordinal` 是新列，存量组全是空值。空值在排序串里被垫到有号组之后
     * （判据见 services/group-order.mjs 的 groupOrderSql），不回填的话老届次一升级就是
     * "所有组都没号"——平时看不出问题，可管理员一拖动某一组，那一组当场拿到 1 号，
     * 其余没号的组整体跳到它后面，顺序像被随机打乱。这里只为**空值**按建组先后补号，
     * 已经排过序的组一律不动。
     */
    run: async () => {
      const batches = await db.all('SELECT DISTINCT batch_id FROM review_group');
      let rows = 0;
      for (const b of batches) {
        const maxRow = await db.get('SELECT COALESCE(MAX(ordinal), 0) AS m FROM review_group WHERE batch_id = ?', [b.batch_id]);
        let next = Number(maxRow?.m || 0);
        const list = await db.all(
          'SELECT id FROM review_group WHERE batch_id = ? AND ordinal IS NULL ORDER BY created_at, id', [b.batch_id]);
        for (const r of list) {
          next += 1;
          await db.run('UPDATE review_group SET ordinal = ? WHERE id = ?', [next, r.id]);
          rows += 1;
        }
      }
      return { batches: batches.length, rows };
    },
  },
];

const isDuplicate = e => /UNIQUE constraint failed/i.test(String(e?.message || e || ''));

const RUNNING_PREFIX = 'running:';
/** M23：running 标记的回收阈值（分钟）。比它更新的标记视为别的实例正在跑，一律不碰。 */
const RUNNING_STALE_MINUTES = 15;

async function claimed(m) {
  try {
    /* 先记"运行中"，成功后再改成完成时间：进程在长迁移中途被杀时，不会留下
       "已登记但没执行完"的永久跳过记录。启动时只回收**超龄**的 running 标记即可重试。 */
    await db.run('INSERT INTO schema_migration (id, title, applied_at) VALUES (?,?,?)',
      [m.id, m.title || null, RUNNING_PREFIX + nowStr()]);
    return true;
  } catch (e) {
    if (isDuplicate(e)) return false;                 // 别的实例（或上一次启动）已经跑过
    throw e;                                          // 表不存在之类的真故障不能当成"已跑过"
  }
}

/**
 * 按登记顺序执行未跑过的升级。
 * @param {{log?:boolean}} opt log=false 时不出声（自检脚本里用）
 * @returns {Promise<{applied: Array<{id:string, title:string, detail:object}>, skipped:number}>}
 */
export async function runDataMigrations({ log = true } = {}) {
  const ids = DATA_MIGRATIONS.map(m => m.id);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  if (dup.length) throw new Error(`数据迁移 id 重复：${dup.join('、')}（id 必须唯一且永不复用）`);

  const applied = [];
  let skipped = 0;
  /* M23：只回收超过阈值的 running 标记，不再开机无条件全删。
     旧写法在多实例冷启动时会把 A 实例**正在执行**的迁移标记删掉，B 实例跟着重复认领，
     像 2026-10.scoring-defaults-per-batch 这类会在重跑时覆盖管理员手工改过的参数。
     applied_at 的 'running:YYYY-MM-DD HH:MM:SS' 后缀按字典序即时间序，拼出阈值串比较即可；
     单实例崩溃后留下的旧标记仍在阈值后被回收，重启可重试（只是要等到超龄，避免误伤在跑的实例）。 */
  const staleBefore = RUNNING_PREFIX + nowStr(new Date(Date.now() - RUNNING_STALE_MINUTES * 60000));
  await db.run("DELETE FROM schema_migration WHERE applied_at LIKE 'running:%' AND applied_at < ?", [staleBefore]);
  for (const m of DATA_MIGRATIONS) {
    if (!await claimed(m)) { skipped += 1; continue; }
    try {
      const detail = (await m.run()) || {};
      await db.run('UPDATE schema_migration SET applied_at = ? WHERE id = ?', [nowStr(), m.id]);
      applied.push({ id: m.id, title: m.title || '', detail });
      if (log) console.log(`[migrate] ${m.id} · ${m.title || ''} ${JSON.stringify(detail)}`);
    } catch (e) {
      await db.run('DELETE FROM schema_migration WHERE id = ?', [m.id]).catch(() => {});
      console.error(`[migrate] ${m.id} 执行失败，已撤销登记等待下次重试：${e.message}`);
      throw e;
    }
  }
  return { applied, skipped };
}

/** 已记账的升级（给 db status 与自检脚本读） */
export const appliedMigrations = async () =>
  (await db.all("SELECT id, title, applied_at FROM schema_migration WHERE applied_at NOT LIKE 'running:%' ORDER BY applied_at")).map(r => ({ ...r }));
