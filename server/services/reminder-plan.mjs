import crypto from 'node:crypto';
import { db } from '../db/index.mjs';
import { nowStr, clean, parseStr } from '../lib/util.mjs';
import { badRequest, notFound, conflict } from '../lib/errors.mjs';
import { getParams } from '../lib/params.mjs';
import { sendSms, smsStatus } from './notify.mjs';
import { audit, auditSystem } from '../lib/audit.mjs';

/**
 * 定时提醒计划。
 *
 * 口径（与需求确认一致）：
 *   · 默认只有一条——评审结束前 48 小时给"还没评完的人"发一次，可在届次参数里关掉或改提前量；
 *   · 管理员可另加任意条自定义提醒，每条就是一个独立时间点，到点各发一次；
 *   · 两者互不冲突：同一轮里同一个专家即使命中多条计划也只收到一条（不重复轰炸），
 *     而各自的"发过没有"记在自己的计划行上，不会互相抑制。
 *
 * 为什么"发过没有"记在计划行而不是去 reminder 表里查：提醒对象是"当时还没评完的人"，
 * 每轮都是不同的一批人，只有计划行本身能回答"这一轮跑过了没有"。
 * sent_at 同时是多实例的抢占锁（UPDATE ... WHERE sent_at IS NULL）——
 * 云托管两台实例同时到点，也只有一台真的发出去。
 */

const DEFAULT_ID = batchId => `default:${batchId}`;
const DEFAULT_LABEL = '截止前自动提醒';
const newId = () => crypto.randomBytes(16).toString('hex');
/* 发送锁借用 sent_to（真实发送人数不会是负数）：-1＝某实例正在发送，sent_at 仍为空。
   note 里带抢占时刻，进程在"已抢占、未发送完"之间崩掉时按超龄解锁，下一轮心跳补发。 */
const SENDING_MARK = -1;
const SENDING_NOTE = '发送中:';
const SENDING_LOCK_MS = 10 * 60 * 1000;

/** 内置那条的应发时刻：截止前 N 小时。届次时间或参数一变就跟着重算（已发出的留作历史不动） */
async function defaultTarget(b) {
  if (!b.review_end) return null;
  let p;
  try { p = await getParams(b.id); }
  catch (e) {
    /* 参数读取失败不等于“没配置”：前者是异常，后者才该回落默认值。
       静默按 48 小时发提醒会让管理员以为关掉了，实际到点仍发。 */
    console.warn(`[reminder] 读取届次 ${b.id} 参数失败，跳过内置提醒：${e.message}`);
    return null;
  }
  const hours = Math.max(0, Number(p?.deadline_reminder_hours ?? 48) || 0);
  if (!hours) return null;                                  // 0 = 关掉这一条
  const t = parseStr(b.review_end);
  if (!t) return null;
  return nowStr(new Date(t.getTime() - hours * 3600000));
}

/** 把每个届次的内置行对齐到当前的截止时间（新建届次、改时间、改提前量都靠这一步收敛） */
async function alignDefaultPlans(now) {
  const batches = await db.all("SELECT id, review_end FROM batch WHERE review_end IS NOT NULL AND review_end <> ''");
  for (const b of batches) {
    const target = await defaultTarget(b);
    const row = await db.get('SELECT id, sent_at FROM reminder_plan WHERE id = ?', [DEFAULT_ID(b.id)]);
    if (!target) {
      /* 关掉或没设截止时间：只撤掉还没发的那条。已发出的不动——那是历史事实，
         删掉计划行会让"那天到底提醒过没有"在账上凭空消失。 */
      if (row && !row.sent_at) await db.run('DELETE FROM reminder_plan WHERE id = ?', [row.id]);
      continue;
    }
    if (!row) {
      await db.run(`INSERT INTO reminder_plan (id, batch_id, kind, at_time, label, enabled, sent_to, created_at)
        VALUES (?, ?, 'default', ?, ?, 1, 0, ?)`, [DEFAULT_ID(b.id), b.id, target, DEFAULT_LABEL, now]);
    } else if (!row.sent_at) {
      await db.run('UPDATE reminder_plan SET at_time = ?, label = ? WHERE id = ?', [target, DEFAULT_LABEL, row.id]);
    }
  }
}

/** 该届次里"还没评完"的专家：待评、进行中、需重评都算；已提交与任务已被收回的不打扰 */
async function pendingExperts(batchId) {
  return await db.all(
    `SELECT DISTINCT t.expert_id, a.name FROM assign_task t JOIN account a ON a.id = t.expert_id
      WHERE t.batch_id = ? AND t.active_key IS NOT NULL AND t.status IN ('pending','in_progress','needs_recheck')
      ORDER BY a.name`, [batchId]);
}

/** 上次进程在发送中途崩掉时留下的"发送中"锁：超龄才解锁，正在发送的不会被误抢 */
async function recoverStaleSending(now) {
  const rows = await db.all('SELECT id, note FROM reminder_plan WHERE sent_at IS NULL AND sent_to < 0 AND note LIKE ?',
    [`${SENDING_NOTE}%`]);
  const nowMs = parseStr(now)?.getTime() ?? Date.now();
  for (const r of rows) {
    const claimedAt = parseStr(String(r.note || '').slice(SENDING_NOTE.length));
    if (!claimedAt || nowMs - claimedAt.getTime() < SENDING_LOCK_MS) continue;
    await db.run('UPDATE reminder_plan SET sent_to = 0, note = NULL WHERE id = ? AND sent_to < 0 AND note = ?', [r.id, r.note]);
  }
}

/**
 * 心跳入口：每分钟醒一次，先对齐内置计划、再处理所有到点未发的。
 * 错过时点不丢——届次建得晚、系统停机几小时，下一次心跳仍会补发一次（且仅一次）。
 */
export async function tickReminderPlans({ now = nowStr(), actor = null } = {}) {
  await alignDefaultPlans(now);
  await recoverStaleSending(now);
  const due = await db.all(
    'SELECT * FROM reminder_plan WHERE enabled = 1 AND sent_at IS NULL AND at_time <= ? ORDER BY at_time, created_at', [now]);
  if (!due.length) return { sent: 0, plans: [] };
  const done = [];
  /** 本轮已发过的专家：多条计划同时到点时，同一个人只收一条 */
  const already = new Set();
  for (const p of due) {
    /* 抢占但不写 sent_at：sent_at 只在发送成功后落库，中途崩溃下一轮还能补发这一轮。
       sent_to=-1 是并发锁（两台实例只有一台抢得到），note 记下抢占时刻供超龄回收。 */
    const claim = await db.run(
      'UPDATE reminder_plan SET sent_to = ?, note = ? WHERE id = ? AND sent_at IS NULL AND sent_to >= 0',
      [SENDING_MARK, `${SENDING_NOTE}${now}`, p.id]);
    if (!Number(claim?.changes || 0)) continue;
    const inserted = [];
    try {
      const batch = await db.get('SELECT name, review_end FROM batch WHERE id = ?', [p.batch_id]);
      const targets = (await pendingExperts(p.batch_id)).filter(e => !already.has(e.expert_id));
      /* 两个时间都要真解得开才算"还剩几小时"：原先直接 `Date - Date`，库里的截止是空或脏值时
         得到 NaN，界面上就写"还剩 NaN 小时"；`parseStr` 现在对脏值给 null，null 参与减法又会被
         当成 0（"还剩 0 小时"同样是假事实）。算不出来就干脆不写这一段。 */
      const endAt = parseStr(batch?.review_end), nowAt = parseStr(now);
      const hoursLeft = endAt && nowAt ? Math.max(0, Math.round((endAt - nowAt) / 3600000)) : null;
      const content = `「${batch?.name || '本届次'}」评审将于 ${batch?.review_end || '截止时间'} 截止`
        + (hoursLeft === null ? '' : `（还剩 ${hoursLeft} 小时）`) + '，请尽快完成剩余评审对象的评价并提交。';
      let note;
      if (!targets.length) {
        note = '到点时没有未评完的专家，本轮未发送';
      } else {
        for (const e of targets) {
          const id = newId();
          await db.run(`INSERT INTO reminder (id, batch_id, expert_id, channel, content, sent_by, sent_at)
            VALUES (?,?,?,?,?,?,?)`, [id, p.batch_id, e.expert_id, 'site', content, actor, now]);
          inserted.push(id);
        }
        const sms = await sendSms({ expertIds: targets.map(t => t.expert_id), content });
        note = sms.sent ? `站内 ${targets.length} 条 · 短信 ${sms.sent} 条`
          : `站内 ${targets.length} 条 · 短信未发送（${sms.reason || '未启用'}）`;
        if (sms.failed) note += ` · 短信失败 ${sms.failed} 条`;
      }
      /* 站内与短信都处理完才写 sent_at 与真实人数，锁一并还原；带 sent_to=-1 条件防止重复落账 */
      const written = await db.run(
        'UPDATE reminder_plan SET sent_at = ?, sent_to = ?, note = ? WHERE id = ? AND sent_to = ?',
        [now, targets.length, clean(note, 300), p.id, SENDING_MARK]);
      if (!Number(written?.changes || 0)) {
        /* 锁已被别的实例接管或超时回收：撤掉本轮写入的站内提醒，避免同一专家收到两条 */
        for (const id of inserted) await db.run('DELETE FROM reminder WHERE id = ?', [id]).catch(() => {});
        continue;
      }
      targets.forEach(e => already.add(e.expert_id));
      /* 自动发出去的那一条也要留痕：心跳里没有 req，走 auditSystem（角色记为 system）。
         "谁在什么时候收到过系统提醒"是事后争议最常问的一句，不能只落在计划行的 note 里。 */
      await auditSystem({ action: 'reminder.auto_send', objectType: 'reminder_plan', objectId: p.id,
        objectLabel: p.at_time, batchId: p.batch_id, detail: { kind: p.kind, sent_to: targets.length, note } });
      done.push({ plan_id: p.id, kind: p.kind, at_time: p.at_time, sent_to: targets.length, note });
    } catch (e) {
      /* 发送中途失败：撤回刚写的站内提醒并放锁，下一轮心跳重发；same-expert-only-one 仍由 already 保证 */
      for (const id of inserted) await db.run('DELETE FROM reminder WHERE id = ?', [id]).catch(() => {});
      await db.run('UPDATE reminder_plan SET sent_to = 0, note = NULL WHERE id = ? AND sent_to = ?',
        [p.id, SENDING_MARK]).catch(() => {});
      throw e;
    }
  }
  return { sent: done.length, plans: done };
}

/** 计划清单（界面按 state 显示：waiting 待发 / sent 已发 / off 已停用 / overdue 到点未发） */
export async function listPlans(batchId) {
  if (!batchId) throw badRequest('请指定届次');
  const rows = await db.all('SELECT * FROM reminder_plan WHERE batch_id = ? ORDER BY at_time', [batchId]);
  const now = nowStr();
  return {
    channel: smsStatus(),
    plans: rows.map(r => ({
      id: r.id, kind: r.kind, at_time: r.at_time, label: r.label || '', enabled: Number(r.enabled) === 1,
      sent_at: r.sent_at || null, sent_to: Number(r.sent_to) || 0, note: r.note || '',
      state: r.sent_at ? 'sent' : (Number(r.enabled) === 0 ? 'off' : (r.at_time <= now ? 'overdue' : 'waiting')),
    })),
  };
}

/** 手动加一条自定义提醒时间点 */
export async function addPlan({ batchId, atTime, label, actorId }) {
  const at = String(atTime || '').trim().replace('T', ' ').replace(/\//g, '-').slice(0, 19);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(at)) throw badRequest('提醒时间要写成 2026-11-15 18:00');
  const full = at.length === 16 ? `${at}:00` : at;
  /* new Date('2024-13-45 99:99') 不是 null 而是 Invalid Date：只判"有没有解析出对象"等于没判，
     会让一条永远不到的计划挂在清单上，管理员以为安排了提醒。时间分量必须真的存在过。 */
  const t = parseStr(full);
  if (!t || Number.isNaN(t.getTime())) throw badRequest(`提醒时间「${at}」不是有效日期，请按 2026-11-15 18:00 填写`);
  const batch = await db.get('SELECT id FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  const id = newId();
  await db.run(`INSERT INTO reminder_plan (id, batch_id, kind, at_time, label, enabled, sent_to, created_at, created_by)
    VALUES (?, ?, 'custom', ?, ?, 1, 0, ?, ?)`, [id, batchId, full, clean(label, 100) || null, nowStr(), actorId]);
  return { id, batch_id: batchId, at_time: full, label: clean(label, 100) || '' };
}

/**
 * 删除一条计划。内置那条不允许删（要关请在届次参数里把提前小时数设为 0），
 * 已发出的要显式确认——否则管理员以为"删了计划提醒就撤回了"，而站内信已经在专家收件箱里。
 */
export async function removePlan(id, { confirm = false } = {}) {
  const p = await db.get('SELECT * FROM reminder_plan WHERE id = ?', [id]);
  if (!p) throw notFound('提醒计划不存在');
  if (p.kind === 'default') throw badRequest('内置的「截止前自动提醒」不能删除；要关掉请在届次参数里把提前小时数设为 0');
  if (p.sent_at && !confirm) throw conflict(`这条提醒已于 ${p.sent_at} 发出（${p.sent_to} 人收到）；删除计划不会撤回已发出的提醒，确认无需撤回再删`);
  await db.run('DELETE FROM reminder_plan WHERE id = ?', [id]);
  return { id, removed: true, was_sent: !!p.sent_at };
}

/** 停用/启用一条计划（不删行，历史与"发过没有"都留着） */
export async function togglePlan(id, enabled) {
  const p = await db.get('SELECT * FROM reminder_plan WHERE id = ?', [id]);
  if (!p) throw notFound('提醒计划不存在');
  await db.run('UPDATE reminder_plan SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  return { id, enabled: !!enabled };
}

/** 留痕统一出口：动作名与对象类型只在这里拼一次 */
export async function auditPlan(req, action, plan, detail) {
  await audit(req, { action, objectType: 'reminder_plan', objectId: plan.id, objectLabel: plan.at_time || '',
    batchId: plan.batch_id, detail: detail || {} });
}
