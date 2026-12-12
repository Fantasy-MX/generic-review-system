import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { nowStr } from '../lib/util.mjs';
import { auditSystem } from '../lib/audit.mjs';
import { createBackup, getPlan, isBusy, recoverStaleRuns } from './backup.mjs';
import { dayKeyOf, parseAtTime } from './backup-plan.mjs';

/**
 * 备份定时器。
 *
 * 不做成一个"独立进程/cron 依赖"，而是进程内一个每分钟醒一次的循环：
 * 云托管多实例时每个实例都会醒，但**同一天只能落一份**——靠 backup_record.day_key 的唯一约束
 * 与写库前的检查共同保证（谁先写进库谁负责，另外的实例直接跳过）。
 *
 * 三条不可省的行为：
 *  · 到点时如果上一份还在跑（isBusy）就跳过本轮，等下一次再试，绝不叠两份重 IO；
 *  · 失败要出声：写进失败记录与日志，界面统计里"最近一次失败"看得到（不能静默漏过一整个学期）；
 *  · 定时器必须是 unref 的 + 能被 stop()：否则 `npm run test:*` 这类脚本进程不会退出，
 *    热更新时也会留下一个打不断的老计时器。
 */

let timer = null;
let currentTick = null;
let lastTickDay = null;
let failures = 0;
/** 定时失败后的退避时刻（毫秒时间戳）：0 = 不拦。见 tick() 里的说明 */
let nextTryAt = 0;

export function schedulerStatus() {
  return {
    running: Boolean(timer), tick_ms: config.backup.tickMs, failures, last_tick_day: lastTickDay,
    retry_after: nextTryAt > Date.now() ? nowStr(new Date(nextTryAt)) : null,
  };
}

/**
 * 到没到点：今天这个时刻已经过了、且今天还没有成功的定时备份。
 * @param plan 当前计划
 * @param now  判定时刻（测试注入）
 */
export function isDue(plan, now = new Date()) {
  if (!plan.enabled) return false;
  const at = parseAtTime(plan.at_time);
  if (!at) return false;                 // 时刻写坏：宁可一次都不触发，也不顺延到另一个钟点偷偷备份
  const due = new Date(now.getFullYear(), now.getMonth(), now.getDate(), at.hour, at.minute, 0, 0);
  if (now.getTime() < due.getTime()) return false;
  return true;
}

export async function tick({ now = new Date(), actorId = null, force = false } = {}) {
  const day = dayKeyOf(now);
  lastTickDay = day;
  if (isBusy()) return { skipped: 'busy' };
  await recoverStaleRuns().catch(() => ({ backups: 0, restores: 0 })); // 持续运行时也回收死亡实例的僵尸备份
  /* 失败后退避：一台盘满或权限不对的机器，让定时器每 60 秒撞一次墙只会把日志与留痕刷满，
     管理员第二天看见的是一屏同样的错误。退避时长 BACKUP_RETRY_MINUTES（默认 30 分钟）。
     管理员按「按定时逻辑试跑一次」是明确的人工动作，不受退避限制（force）。 */
  if (!force && nextTryAt > now.getTime()) {
    return { skipped: 'backoff', retry_after: nowStr(new Date(nextTryAt)) };
  }
  let plan;
  try { plan = await getPlan(now); } catch (e) { return { skipped: 'plan_error', error: e.message }; }
  if (!isDue(plan, now)) return { skipped: 'not_due', next_run_at: plan.next_run_at };
  const done = await db.get("SELECT id FROM backup_record WHERE day_key = ? AND status IN ('success','running')", [day]);
  if (done) return { skipped: 'already_done', id: done.id };
  try {
    const r = await createBackup({ kind: 'scheduled', actorId, dayKey: day, note: `每日定时备份（${plan.at_time}）` });
    if (r?.skipped) return { skipped: 'already_done', id: r.id, reason: r.reason };
    if (r?.status === 'failed') throw new Error(`备份内容校验不通过，已保留待排查：${r.verify_message || r.id}`);
    failures = 0;
    nextTryAt = 0;
    /* 自动动作同样要留痕：日志页必须能回答"那天到底备了什么、校验过没有"，
       否则出问题只能翻容器日志，而容器日志是会滚掉的。 */
    await auditSystem({
      action: 'backup.auto', objectType: 'backup', objectId: r.id,
      detail: { day_key: day, scope: r.scope, bytes: r.bytes, materials: r.materials, verify: r.verify, issues: (r.issues || []).length },
    });
    return { ran: true, ...r };
  } catch (e) {
    failures += 1;
    nextTryAt = now.getTime() + Math.max(1, Number(config.backup.retryMinutes || 30)) * 60000;
    await auditSystem({
      action: 'backup.auto', objectType: 'backup', objectId: null,
      detail: { day_key: day, failed: true, attempt: failures, error: String(e?.message || e).slice(0, 400) },
    });
    /* 定时失败不能只写进日志文件里等人去翻：留一条失败记录，界面统计会显示"最近一次失败" */
    console.error(`[backup] 定时备份失败（${day}，第 ${failures} 次）：${e?.message || e}`);
    return { ran: false, error: e?.message || String(e) };
  }
}

export function startBackupScheduler({ everyMs = config.backup.tickMs, onTick = null } = {}) {
  if (timer) return timer;
  const run = async () => {
    if (currentTick) return;
    const work = (async () => {
      try {
        const r = await tick({});
        if (onTick && (r?.ran || r?.error)) onTick(r);
      } catch (e) {
        console.error('[backup] 定时器异常（不影响正在进行的评审）：', e?.message || e);
      }
    })();
    currentTick = work;
    try { await work; } finally { if (currentTick === work) currentTick = null; }
  };
  timer = setInterval(run, Math.max(15000, toMs(everyMs)));
  timer.unref?.();               // 不该因为备份定时器而让进程退不出去
  return timer;
}

export function stopBackupScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
export async function waitForBackupScheduler() { if (currentTick) await currentTick; }

const toMs = v => (Number.isFinite(+v) && +v > 0 ? +v : 60000);

/** 手工"现在就按定时逻辑跑一次"，界面排障用：不绕过 day_key 幂等，但绕过失败退避（人是明确意图） */
export async function runNowLikeScheduled(actorId = null) {
  const now = new Date();
  const plan = await getPlan(now);
  return { plan_enabled: plan.enabled, due: isDue(plan, now), result: await tick({ now, actorId, force: true }) };
}

export const nowStamp = () => nowStr();
