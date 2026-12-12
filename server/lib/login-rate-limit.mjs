import config from '../config.mjs';

/**
 * 登录限速（进程内、零依赖）：以「可信来源 IP + 账号」为键，同时限制固定窗口尝试次数与在途并发。
 * req.clientIp 由 app.mjs 基于 Express 的 trust proxy 判定后写入，这里绝不直接读取转发头。
 * 429 发生在查账号、验证码与口令校验之前，因此不会消耗账号的 failed_count/锁定配额。
 */
const buckets = new Map();
let lastSweepAt = 0;

const normalizeIp = req => {
  const ip = String(req.clientIp || req.ip || req.socket?.remoteAddress || 'unknown').trim().toLowerCase();
  return ip.replace(/^::ffff:/, '');
};

function sweep(now, windowMs) {
  if (now - lastSweepAt < windowMs) return;
  lastSweepAt = now;
  for (const [key, bucket] of buckets) {
    if (bucket.inFlight === 0 && now - bucket.lastUsedAt >= windowMs) buckets.delete(key);
  }
}

function acquire(req, login) {
  const options = config.auth.loginRateLimit;
  if (!options.enabled) return null;
  const now = Date.now();
  const windowMs = options.windowSeconds * 1000;
  sweep(now, windowMs);

  /* 账号先由登录路由校验为 <=64 字符；大小写归一避免数据库大小写不敏感时换写法绕过。 */
  const key = `${normalizeIp(req)}\u0000${login.toLowerCase()}`;
  let bucket = buckets.get(key);
  if (!bucket) {
    if (buckets.size >= options.maxKeys) return { allowed: false, retryAfterSeconds: 1 };
    bucket = { startedAt: now, lastUsedAt: now, count: 0, inFlight: 0 };
    buckets.set(key, bucket);
  }
  if (now - bucket.startedAt >= windowMs) {
    bucket.startedAt = now;
    bucket.count = 0;
  }
  bucket.lastUsedAt = now;

  /* 并发拒绝不消耗窗口次数；频次拒绝给出真实窗口剩余时间。 */
  if (bucket.inFlight >= options.maxConcurrent) return { allowed: false, retryAfterSeconds: 1 };
  if (bucket.count >= options.maxAttempts) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.startedAt + windowMs - now) / 1000)) };
  }
  bucket.count += 1;
  bucket.inFlight += 1;

  let released = false;
  return {
    allowed: true,
    release: () => {
      if (released) return;
      released = true;
      bucket.inFlight = Math.max(0, bucket.inFlight - 1);
      bucket.lastUsedAt = Date.now();
    },
  };
}

/** 挂在登录凭据校验之后、业务处理之前；响应结束或连接断开都会释放并发名额。 */
export function loginRateLimit(req, res, next) {
  const login = res.locals.loginCredentials?.login;
  if (typeof login !== 'string' || !login) return next();
  const lease = acquire(req, login);
  if (!lease) return next();
  if (!lease.allowed) {
    res.setHeader('Retry-After', String(lease.retryAfterSeconds));
    res.setHeader('Cache-Control', 'no-store');
    return res.status(429).json({ error: 'LOGIN_RATE_LIMITED', message: '登录尝试过于频繁，请稍后重试' });
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    res.removeListener('finish', release);
    res.removeListener('close', release);
    lease.release();
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}
