import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import config from '../config.mjs';

/**
 * 恢复/换库期间的全局维护闸。新请求在读取请求体之前即被拒绝；已有请求排空后才允许换库。
 * 只有发起恢复的请求上下文可以穿过闸门，避免把恢复请求自己也挡死。
 */
const context = new AsyncLocalStorage();
const state = { active: false, reason: '', activeRequests: 0, startedAt: null };
const waiters = new Set();
let queue = Promise.resolve();

function notify() {
  for (const wake of waiters) wake();
}

export function maintenanceContext() {
  return context.getStore() || {};
}

export function maintenanceGate(req, res, next) {
  if (/^\/api\/health(?:\/|$)/i.test(req.path)) return next();
  const current = maintenanceContext();
  if (!current.maintenance && fs.existsSync(path.join(config.backup.dir, '.restore.lock'))) {
    res.setHeader('Retry-After', '5'); res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ error: 'MAINTENANCE', message: '另一实例正在恢复备份，请稍后重试；当前操作未执行' });
  }
  if (state.active && !current.maintenance) {
    res.setHeader('Retry-After', '5');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ error: 'MAINTENANCE', message: '系统正在恢复备份，请稍后重试；当前操作未执行' });
  }
  state.activeRequests += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.activeRequests = Math.max(0, state.activeRequests - 1);
    notify();
  };
  res.once('finish', release);
  res.once('close', release);
  context.run({ ...current, requestId: current.requestId || `${Date.now()}:${Math.random()}`, maintenance: !!current.maintenance }, next);
}

async function drain(excludeCurrent, timeoutMs) {
  const started = Date.now();
  for (;;) {
    const count = state.activeRequests - (excludeCurrent ? 1 : 0);
    if (count <= 0) return;
    if (Date.now() - started > timeoutMs) throw new Error(`等待在途请求结束超时（仍有 ${count} 个），已取消本次维护操作`);
    await new Promise(resolve => {
      const timer = setTimeout(() => { waiters.delete(wake); resolve(); }, Math.min(250, timeoutMs));
      const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve(); };
      waiters.add(wake);
      notify();
    });
  }
}

export async function runExclusive(reason, run, { timeoutMs = 30000 } = {}) {
  const previous = queue;
  let release;
  queue = new Promise(resolve => { release = resolve; });
  await previous;
  const current = maintenanceContext();
  state.active = true;
  state.reason = reason;
  state.startedAt = new Date().toISOString();
  try {
    await drain(!!current.requestId, timeoutMs);
    return await context.run({ ...current, maintenance: true }, run);
  } finally {
    state.active = false;
    state.reason = '';
    state.startedAt = null;
    release();
    notify();
  }
}

export function maintenanceStatus() {
  return { active: state.active, external_lock: fs.existsSync(path.join(config.backup.dir, '.restore.lock')),
    reason: state.reason, started_at: state.startedAt, active_requests: state.activeRequests };
}
