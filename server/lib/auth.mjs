import crypto from 'node:crypto';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { nowStr, hmac, safeEq, addMinutes, parseStr } from './util.mjs';
import { get as cacheGet, set as cacheSet, invalidate as cacheInvalidate } from './authz-cache.mjs';
import { noteWriteDenied } from './audit.mjs';

const KEY_LEN = 32, SALT_LEN = 16;

export function hashPassword(pwd, salt = crypto.randomBytes(SALT_LEN).toString('hex')) {
  const h = crypto.scryptSync(String(pwd), salt, KEY_LEN).toString('hex');
  return { salt, hash: h };
}
export function verifyPassword(pwd, salt, hash) {
  try {
    const h = crypto.scryptSync(String(pwd), salt, KEY_LEN);
    return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
  } catch { return false; }
}

/* ---------- 异步口令散列：请求路径一律用这两个 ----------
 * scrypt 单次实测 34ms（N=16384/r=8/p=1，每次另占约 32MB 内存），而 scryptSync 是**同步**的：
 * 本进程只有一个事件循环，所以"批量建 100 个专家账号"会把所有在线专家的提交与预览
 * 一起冻住 3.4 秒；评审开始那一刻 100 位专家同时登录，也是同样的账。
 * 算法、参数、输出与同步版逐字节一致（crypto.scrypt 就是 scryptSync 的异步形态），
 * 因此老口令照常校验，不需要任何数据迁移。
 * 启动引导（bootstrap/seed）留在同步版：那时还没有并发请求。 */
const scryptAsync = (pwd, salt) => new Promise((resolve, reject) => {
  crypto.scrypt(String(pwd), salt, KEY_LEN, (err, key) => err ? reject(err) : resolve(key));
});

export async function hashPasswordAsync(pwd, salt = crypto.randomBytes(SALT_LEN).toString('hex')) {
  const h = (await scryptAsync(pwd, salt)).toString('hex');
  return { salt, hash: h };
}
export async function verifyPasswordAsync(pwd, salt, hash) {
  try {
    const h = await scryptAsync(pwd, salt);
    return crypto.timingSafeEqual(h, Buffer.from(String(hash || ''), 'hex'));
  } catch { return false; }
}

/**
 * 假校验：账号根本不存在时也做一次等价的 scrypt，恒为 false。
 * 登录接口把"账号不存在"与"密码错"合成同一句话之后，如果响应时间一个 34ms、一个几乎 0ms，
 * 时间差就成了第二条枚举旁路（文案合并等于白做），所以这里补上同量级的开销。
 * 一对 salt/hash 懒生成、全进程复用，不写库也不进日志。
 */
let decoyPair = null;
export async function decoyVerifyPassword(pwd) {
  if (!decoyPair) decoyPair = await hashPasswordAsync(`decoy-${crypto.randomBytes(12).toString('hex')}`);
  return verifyPasswordAsync(String(pwd ?? ''), decoyPair.salt, decoyPair.hash);
}

/**
 * 口令策略。前后端同一套判定，避免"前端放过、后端拒绝"或反之。
 * 要求：长度 ≥10，且同时包含大写字母、小写字母、数字、符号四类中的至少三类
 * （默认四类全要，符号类可豁免以适配习惯；由 PWD_CLASSES 控制）。
 */
export const PWD_MIN_LEN = 10;
export const PWD_CLASSES = [
  { key: 'lower', re: /[a-z]/, label: '小写字母' },
  { key: 'upper', re: /[A-Z]/, label: '大写字母' },
  { key: 'digit', re: /[0-9]/, label: '数字' },
  { key: 'symbol', re: /[^A-Za-z0-9]/, label: '符号' },
];
export const PWD_NEED_CLASSES = 3;

/** @returns {null|string} 通过返回 null，否则返回中文原因 */
export function checkPasswordPolicy(pwd) {
  const s = String(pwd || '');
  if (s.length < PWD_MIN_LEN) return `密码至少 ${PWD_MIN_LEN} 位`;
  if (/\s/.test(s)) return '密码不能包含空格';
  const hit = PWD_CLASSES.filter(c => c.re.test(s));
  if (hit.length < PWD_NEED_CLASSES) {
    const need = PWD_CLASSES.map(c => c.label);
    return `密码需包含 ${need.join('、')} 中的至少 ${PWD_NEED_CLASSES} 类（当前只有${hit.map(c => c.label).join('、') || '无'}）`;
  }
  return null;
}

/**
 * 口令是否已过有效期（等保二级 8.1.4.1「鉴别信息…定期更换」的应用侧落点）。
 *
 * 只在**登录成功之后**判一次，判出来就把 must_change_pwd 置真并落库——
 * 复用首登强制改密那一套闸，因此正在打分的专家不会被打断（他此刻已经在线），
 * 而"下一次登录"这件事本身就把过期口令挡住了。
 *
 * 三个刻意取舍：
 * ① `maxDays <= 0` 直接返回"没过期"——0 是管理员显式表达"本环境不强制更换"，
 *    不是"没配"；没配的情况在 config 里已经按环境给了默认（生产 90 天、本机 0）。
 * ② `pwd_updated_at` 为空按**已过期**处理：库里没有更换记录就等于不知道它换过没有，
 *    对这种情况说"没过期"是把不确定当成安全。历史库存量账号第一次登录会被要求改一次密，
 *    这正是要的效果（管理员建的初始口令本来就只该用一次）。
 * ③ 时间串一律走 `normTime`/`parseStr`：库里两种形态（空格与 `T`）都出现过，
 *    直接 `new Date(s)` 在部分实现对 `T` 之外的形态会给 Invalid Date，判据就静默失效了。
 */
export function passwordExpired(pwdUpdatedAt, maxDays, now = nowStr()) {
  const days = Number(maxDays);
  if (!Number.isFinite(days) || days <= 0) return false;
  const at = parseStr(pwdUpdatedAt);
  if (!at || Number.isNaN(at.getTime())) return true;
  const nowMs = (() => { const d = parseStr(now); return d && !Number.isNaN(d.getTime()) ? d.getTime() : Date.now(); })();
  return nowMs - at.getTime() >= days * 86400000;
}

/**
 * 口令策略的可读描述：供前端（改密弹层、建号提示）与接口文档共用同一份事实来源，
 * 避免"界面写 8 位、后端要 10 位"这类前后端口径不一致。
 */
export function describePasswordPolicy() {
  return {
    min_len: PWD_MIN_LEN,
    need_classes: PWD_NEED_CLASSES,
    no_space: true,
    classes: PWD_CLASSES.map(c => ({ key: c.key, label: c.label })),
    summary: `至少 ${PWD_MIN_LEN} 位，不得含空格，须包含 ${PWD_CLASSES.map(c => c.label).join('、')} 中的至少 ${PWD_NEED_CLASSES} 类`,
  };
}

const CLS_CHARS = {
  lower: 'abcdefghjkmnpqrstuvwxyz',
  upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
  digit: '23456789',
  symbol: '#@%*+-!?=',
};

/**
 * 随机初始口令：默认 12 位，强制包含大小写字母与数字（+1 位符号），
 * 并剔除易混字符（0/O、1/l/I），便于电话或纸质转交。
 */
export function genPassword(len = 12) {
  const n = Math.max(PWD_MIN_LEN, len | 0);
  const pool = CLS_CHARS.lower + CLS_CHARS.upper + CLS_CHARS.digit + CLS_CHARS.symbol;
  const pick = s => s[crypto.randomInt(s.length)];
  const chars = [pick(CLS_CHARS.lower), pick(CLS_CHARS.upper), pick(CLS_CHARS.digit), pick(CLS_CHARS.symbol)];
  while (chars.length < n) chars.push(pick(pool));
  for (let i = chars.length - 1; i > 0; i--) {          // 打散，避免固定位置
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/* ---------- 初始口令的可查看存储 ----------
 * 需求：管理员新建/重置账号时生成的初始密码要能一直查看。
 * 做法：口令本身仍是加盐散列（校验只认散列），额外用 AUTH_SECRET 派生的密钥把明文
 * 做一次 AES-256-GCM 加密存 pwd_enc，仅管理员接口可解密且全程留痕。
 * 专家自行改密后立即清空 pwd_enc —— 此后连管理员也无法看到专家的新密码。
 */
const encKey = () => crypto.createHash('sha256').update(`${config.auth.secret}:pwd-enc`).digest();

export function sealPassword(pwd) {
  try {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
    const ct = Buffer.concat([c.update(String(pwd), 'utf8'), c.final()]);
    return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${ct.toString('base64')}`;
  } catch { return null; }
}

export function unsealPassword(sealed) {
  if (!sealed) return null;
  try {
    const [iv, tag, ct] = String(sealed).split('.');
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  } catch { return null; }
}

/* ---------------- 无状态签名会话（适配多实例 / Serverless） ---------------- */
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');

export function signToken(payload) {
  const body = b64(payload);
  return `${body}.${hmac(config.auth.secret, body)}`;
}
/**
 * 校验签名票据：先认当前密钥，再认轮换期的旧密钥（AUTH_SECRET_PREV）。
 * 用旧密钥验通时返回 rotated=true，让调用方顺手把会话重签成新密钥——
 * 这样换密钥的当天在线专家不被踢下线，链接也不会在读到一半时 403，
 * 而旧密钥的作用范围只到会话自然过期为止。
 * 没有配置 AUTH_SECRET_PREV 时行为与单密钥完全一致（只比一次 HMAC）。
 */
export function verifyTokenEx(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  let payload = null;
  // 顺序固定：当前密钥优先，验通了就不必再算一次旧密钥
  for (const [secret, rotated] of [[config.auth.secret, false], [config.auth.secretPrev, true]]) {
    if (!secret) continue;
    if (!safeEq(hmac(secret, body), sig)) continue;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    return { payload, rotated };
  }
  return null;
}
export function verifyToken(token) {
  const r = verifyTokenEx(token);
  return r ? r.payload : null;
}

export function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const raw = part.slice(i + 1).trim();
    /* 解码必须兜底：`Cookie: grs_sid=%` 这种畸形头会让 decodeURIComponent 抛 URIError，
       而它抛在身份中间件里（不在 h() 的包装下）就是**整个请求没有响应**——客户端只能等到超时，
       比 401 难查得多（等保侧也只会看到一条 unhandled）。解不开就按原文比对，
       反正签名校验通不过，不影响安全边界。 */
    let val = raw;
    try { val = decodeURIComponent(raw); } catch { val = raw; }
    out[part.slice(0, i).trim()] = val;
  }
  return out;
}

/**
 * H3：会话票据绑定"口令版本"，取库里 `pwd_updated_at`（改密/重置时由路由同步更新）。
 * 票据一旦验签通过后与库中当前版本不一致，即视为已改密/已重置，要求重新登录，
 * 不再等 TTL 到期——复制出去的旧票据、退出前泄漏的票据也因此失效。
 * 版本为空表示账号从未改过口令，仍是一个确定的版本值，参与比较。
 */
const pwdVerOf = account => String(account?.pwd_updated_at || '');
const accountCacheGeneration = new Map();

const sessionCookieAttrs = () => {
  const secure = (config.env === 'local' || !config.publicUrlIsHttps) ? '' : '; Secure';
  return `Path=/; HttpOnly; SameSite=Lax${secure}`;
};

export function setSession(res, account) {
  const exp = addMinutes(nowStr(), config.auth.ttlHours * 60);
  const token = signToken({ uid: account.id, role: account.role, pwd_ver: pwdVerOf(account), exp });
  /* Secure 跟随实际对外协议；与 clearSession 共用属性，避免删除 Cookie 匹配不一致。 */
  res.setHeader('Set-Cookie',
    `${config.auth.cookieName}=${token}; ${sessionCookieAttrs()}; Expires=${new Date(exp.replace(' ', 'T')).toUTCString()}`);
}
/**
 * 退出只清浏览器 Cookie，**不做服务端吊销**：无状态票据一旦签发，在 TTL 内仍可通过签名校验。
 * 真正的收紧靠 H3 的口令版本闸（改密/重置立即让旧票据失效）；"退出"这件事本身
 * 不提供跨设备吊销语义——复制出去的票据要失效，须由管理员重置该账号口令。
 * （多实例下引入 denylist 需要共享存储，与"无状态票据适配 Serverless"的设计前提冲突，故不采用。）
 */
export function clearSession(res) {
  res.setHeader('Set-Cookie', `${config.auth.cookieName}=; ${sessionCookieAttrs()}; Max-Age=0`);
}

export async function currentAccount(req) {
  const seen = verifyTokenEx(parseCookies(req)[config.auth.cookieName]);
  if (!seen) return null;
  const { payload, rotated } = seen;
  if (payload.exp && payload.exp < nowStr()) return null;
  req.sessionRotated = rotated;                 // 旧密钥签发的会话：由上层中间件重签一次（见 app.mjs）
  /* 每请求一次的认身份查询：只取业务真正用到的列。
     早先的 SELECT * 会把 password_hash / password_salt / pwd_enc 一起读出来放进
     每个请求的 req.account（还会进 authz 缓存），既白白传数据又大内存占用面。 */
  const key = `acc:${payload.uid}`;
  /* 管理员身份不读、不写 TTL 缓存：其管辖关系与角色属于高权限边界，必须每次按库内实时值裁决。
     role 来自已验签票据，可信地决定本次是否绕过；其他角色继续沿用原缓存以保留材料翻阅性能。 */
  const uncachedManagement = payload.role === 'admin' || payload.role === 'department_admin';
  const cached = uncachedManagement ? undefined : cacheGet(key);
  if (cached !== undefined) {
    if (payload.pwd_ver !== undefined && payload.pwd_ver !== pwdVerOf(cached)) return null;
    return cached;
  }
  /* 缓存代次防止“查询进行中→管理员停用/改密→旧查询回填缓存”的竞态。
     两次重读足够收敛；并发失效发生时宁可多查一次，也不把失效前的身份返回。 */
  for (let attempt = 0; attempt < 2; attempt++) {
    const generation = accountCacheGeneration.get(payload.uid) || 0;
    const acc = await db.get(
      "SELECT id, login_name, name, role, department_name, must_change_pwd, pwd_updated_at FROM account WHERE id = ? AND status = ?",
      [payload.uid, 'active']);
    if ((accountCacheGeneration.get(payload.uid) || 0) !== generation) continue;
    const out = acc || null;
    /* H3：验签后再比对口令版本——改密/重置后旧票据立即失效，要求重登录。
       兼容窗口：升级前签发的票据没有 `pwd_ver`，放行到自然过期（最迟一个会话 TTL），
       避免升级当天全员被踢下线；窗口内账号一旦改密，票据重签时就会带上新版本。 */
    if (out && payload.pwd_ver !== undefined && payload.pwd_ver !== pwdVerOf(out)) return null;
    if (out && !uncachedManagement) cacheSet(key, out);
    return out;
  }
  return null;
}

/** 账号被停用/改名/改密后立即失效，不等 TTL 到期（收紧权限不允许有窗口） */
export function invalidateAccountCache(accountId) {
  accountCacheGeneration.set(accountId, (accountCacheGeneration.get(accountId) || 0) + 1);
  cacheInvalidate(`acc:${accountId}`);
  cacheInvalidate(`view:${accountId}:`);   // 只清该账号的材料查看权，不牵连其他人
}

/**
 * 生成预览授权票据：材料查看权由服务端裁决，URL 不暴露存储路径。
 *
 * 票据必须绑定"具体账号"，不能只标一个 'admin' 角色。预览票据的有效期与会话同级
 * （默认 2 小时，为了让专家连续读完一份长主材料），若票面只写角色，那么把某位管理员
 * 停用或降级后的两小时内，他此前打开的预览页仍能继续取全文——这正是"权限收紧不许有窗口"
 * 要防的那类漏洞。绑定账号 id 后，取流时每次回库确认账号仍为 active 且仍有查看权。
 */
export function signPreview(versionId, accountId, pwdUpdatedAt) {
  return signToken({ v: versionId, e: accountId, pv: pwdVerOf({ pwd_updated_at: pwdUpdatedAt }),
    exp: addMinutes(nowStr(), config.preview.ttlSeconds / 60) });
}
export function verifyPreview(token) {
  const p = verifyToken(token);
  if (!p || !p.v || (p.exp && p.exp < nowStr())) return null;
  return p;
}

/* ---------------- 中间件 ---------------- */
/**
 * 「还没换口令」的账号还能走哪几条路——只在 `ENFORCE_PWD_CHANGE=on` 时用到。
 * 判据用完整路径（`req.originalUrl`）而不是 `req.path`：这些中间件挂在子路由上，
 * `req.path` 是去掉挂载前缀之后的那一截，拿它比前缀会误判（幂等 scope 那条坑同一族）。
 * 留出来的四条都是"换口令这件事本身需要的"：认身份（界面拿 must_change_pwd 靠它）、
 * 改密、退出、以及界面渲染字典与版本用的只读 meta。
 */
const PWD_CHANGE_ALLOWED = /^\/api\/auth\/(me|password|logout)\b|^\/api\/meta\/\w+\b/;
export function pwdChangeGateBlocked(pathname, mustChangePwd) {
  return !!mustChangePwd && !PWD_CHANGE_ALLOWED.test(String(pathname || ''));
}

export function requireRole(...roles) {
  return async (req, res, next) => {
    /* app 级中间件已解析过一次身份（req.account）。这里复用它，避免每个请求两次
       SELECT account 的往返；只有全局中间件没跑到的场景才回退到重新解析。
       判据必须是 `!== undefined` 而不是 `??`：中间件解不出来时写的是 **null**，
       用 ?? 会把 null 当成"没解析过"再解析一次——畸形 Cookie 就是在这里二次抛错的。 */
    const acc = req.account !== undefined ? req.account : await currentAccount(req);
    if (!acc) return res.status(401).json({ error: 'UNAUTHORIZED', message: '请先登录' });
    /* 401 不写审计（无凭据即可刷，写日志等于帮人灌库），403 的写操作要写：
       等保要能回答"谁试过改什么没改成"，判据只在 audit.mjs 的 noteWriteDenied() 一处。 */
    if (roles.length && !roles.includes(acc.role)) {
      Promise.resolve(noteWriteDenied(req, 'FORBIDDEN', '无该操作权限', acc)).catch(() => { /* 留痕失败不改变答复 */ });
      return res.status(403).json({ error: 'FORBIDDEN', message: '无该操作权限' });
    }
    /* 服务端这道闸与界面那道是同一个开关（ENFORCE_PWD_CHANGE，默认 off = 允许带着初始口令直接打分）：
       开了之后，没换过口令的账号除了改密与退出，业务接口一律 403，中文原因说清楚下一步做什么。 */
    if (config.auth.enforcePwdChange && pwdChangeGateBlocked(req.originalUrl, !!acc.must_change_pwd)) {
      Promise.resolve(noteWriteDenied(req, 'PASSWORD_CHANGE_REQUIRED', '请先修改初始密码后再继续操作', acc)).catch(() => { /* 同上 */ });
      return res.status(403).json({ error: 'PASSWORD_CHANGE_REQUIRED', message: '请先修改初始密码后再继续操作' });
    }
    req.account = acc;
    /** 密钥轮换：会话是上一把密钥签的，就在这里顺手用新密钥重签一次，客户端无感 */
    if (req.sessionRotated) { setSession(res, acc); req.sessionRotated = false; }
    next();
  };
}

/** 管理端两种角色：超级管理员 admin 与部门管理员 department_admin。 */
export const requireManagement = () => requireRole('admin', 'department_admin');
/** 全局配置、账号、备份恢复等系统级操作仅超级管理员可用。 */
export const requireSuperAdmin = () => requireRole('admin');

/**
 * 登录失败限次。
 * M8：锁定时**不清零 failed_count**——旧写法在触发锁定时把次数写回 0，
 * 锁定到期后又回到"零失败"状态，验证码渐进闸被重置，形成"错 5 次→锁 15 分钟→再免验证码错 5 次"的循环。
 * 保留累计次数后，解锁后仍立即落入 requiredForCaptcha 的区间，必须带验证码登录；
 * 次数只在 clearLoginFail（登录成功 / 管理员重置口令）时归零。
 */
export async function recordLoginFail(acc) {
  /* 原子自增 + 同事务内读回：原先用事务外读到的 failed_count + 1 写回，
     同一账号并发错密时互相覆盖（实测 5 并发最后只剩 1 次），锁定与渐进验证码形同虚设。 */
  return db.tx(async t => {
    await t.run('UPDATE account SET failed_count = failed_count + 1 WHERE id = ?', [acc.id]);
    const row = await t.get('SELECT failed_count FROM account WHERE id = ?', [acc.id]);
    const failed = Number(row?.failed_count || 0);
    const lock = failed >= config.auth.maxFails ? addMinutes(nowStr(), config.auth.lockMinutes) : null;
    if (lock) await t.run('UPDATE account SET locked_until = ? WHERE id = ?', [lock, acc.id]);
    return lock;
  });
}
export async function clearLoginFail(acc) {
  await db.run('UPDATE account SET failed_count = 0, locked_until = NULL, last_login_at = ? WHERE id = ?', [nowStr(), acc.id]);
}
