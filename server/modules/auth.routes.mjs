import express, { Router } from 'express';
import config from '../config.mjs';
import { create as newCaptcha, verify as verifyCaptcha, svgDataUri, requiredFor as requiredForCaptcha } from '../lib/captcha.mjs';
import { db } from '../db/index.mjs';
import { h, ok } from '../lib/http.mjs';
import { verifyPasswordAsync, decoyVerifyPassword, setSession, clearSession, requireRole, recordLoginFail, clearLoginFail, hashPasswordAsync, checkPasswordPolicy, describePasswordPolicy, invalidateAccountCache, passwordExpired } from '../lib/auth.mjs';
import { nowStr, clean } from '../lib/util.mjs';
import { badRequest, unauthorized, notFound } from '../lib/errors.mjs';
import { noteCaptcha } from '../lib/metrics.mjs';
import { audit } from '../lib/audit.mjs';
import { autoAdvanceAll, adminMaintenance } from '../services/batch-auto.mjs';
import { loginRateLimit } from '../lib/login-rate-limit.mjs';
import { adminScope } from '../lib/access.mjs';

const r = Router();

/** 登录字段只接受字符串并先限长，避免对象强转、超长键进入内存限速表或口令校验。 */
function loginCredentials(req, res, next) {
  const login = typeof req.body?.login_name === 'string' ? req.body.login_name.trim() : '';
  const pwd = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!login || !pwd) return next(badRequest('请输入账号与密码'));
  if (login.length > 64) return next(badRequest('账号长度不能超过 64 个字符'));
  if (pwd.length > 128) return next(badRequest('密码长度不能超过 128 个字符'));
  res.locals.loginCredentials = { login, pwd };
  next();
}

/* 公开的口令策略描述：前端据此校验与提示，规则只在 lib/auth.mjs 定义一次 */
r.get('/pwd-policy', h(async (req, res) => ok(res, { policy: describePasswordPolicy() })));

/**
 * 下发一张登录图形验证码：图片用 data URI 形式的 SVG，前端只把它交给 <img src>。
 * 免登录（登录页本来就没有身份），无状态、不落库——每个实例自己签、任何实例都能验，
 * 所以云托管扩缩容或实例回收都不会让正在输验证码的人莫名其妙地失败。
 * 关掉开关时如实回 enabled:false，前端据此不显示这一行，而不是显示一张点不动的图。
 *
 * 渐进式：带 login_name 来问，服务端按这个账号的累计失败次数决定 required。
 * required=false 时连图片都不给（登录页那一行就整条藏起来），要填的时候再取一张。
 * 账号不存在与刚建好的账号一样是 0 次失败，所以这一条不新增"这个账号名存不存在"的差别。
 */
r.get('/captcha', h(async (req, res) => {
  const policy = { enabled: config.captcha.enabled, required: false, after_fails: config.captcha.afterFails };
  if (!config.captcha.enabled) return ok(res, policy);
  const login = clean(req.query?.login_name, 64);
  const acc = login ? await db.get('SELECT id, failed_count FROM account WHERE login_name = ?', [login]) : null;
  if (!requiredForCaptcha(acc?.failed_count)) return ok(res, policy);
  const c = newCaptcha(login);        // 票据绑定这个账号名：换账号必须换码（见 lib/captcha.mjs）
  /* answer 只在**本机开发环境**回传：本机有四十多处自动化回归要打登录接口，
     也要能走完整的"取码→带答案提交"路径来验收这道闸；生产（部署文档要求
     NODE_ENV=production）不下发答案，票面签的也只是答案的摘要（HMAC）。
     这条例外写得难看但必须写明，因为它是本系统里唯一"按环境放宽凭据"的地方。 */
  ok(res, {
    enabled: true, required: true, after_fails: config.captcha.afterFails,
    token: c.token, image: svgDataUri(c.svg),
    expires_in: c.expires_in, expires_at: c.expires_at,
    ...(config.env === 'local' ? { answer: c.text } : {}),
  });
}));

r.post('/login', express.json({ limit: config.auth.loginBodyMaxBytes }), loginCredentials, loginRateLimit, h(async (req, res) => {
  const { login, pwd } = res.locals.loginCredentials;
  const acc = await db.get('SELECT * FROM account WHERE login_name = ?', [login]);
  /* 验证码按"这个账号已经错了几次"决定要不要（见 lib/captcha.mjs 的渐进式口径）。
     读账号发生在校验之前只是取值，判定与返回一律在验证码之后，所以这里不会先把账号存在与否说出去。
     另一条刻意的口径：验证码被拒**不消耗"密码错误锁定"配额**，否则任何人拿错码连点五次
     就能把某位专家锁在门外（这是拒绝服务，不是防护）。 */
  if (requiredForCaptcha(acc?.failed_count)) {
    const st = verifyCaptcha(req.body?.captcha_token, req.body?.captcha_answer, login);
    if (st !== 'ok') {
      noteCaptcha(st);
      throw badRequest(st === 'expired' ? '验证码已过期，请点击图片换一张后重试'
        : st === 'missing' ? '请输入图中验证码' : '验证码不正确，请点击图片换一张后重试');
    }
  }
  /* 登录失败文案：账号不存在与密码错**必须是同一句话**。这不是措辞洁癖——渐进式验证码按
     "这个账号已经错了几次"决定要不要码，而不存在的账号永远 0 次失败、永远不需要码。
     两种情况一旦能用文案区分，任何人拿一批候选账号名各打一次就能把真实账号挑出来
     （零验证码、零锁定、零留痕），§8.4 立这道闸要防的枚举恰好就是这么走的。
     不存在时也做一次等价耗时的假校验，免得响应时间差成为第二条旁路（见 lib/auth.mjs）。
     真实原因只进服务端日志：既不写审计也不消耗锁定配额——无需凭据即可触发的路径写日志
     等于帮人灌库，这与"验证码被拒不写审计"是同一条口径。
     刻意的例外有两处：「已停用」与「已临时锁定」仍单独提示。它们只暴露"这个账号存在且当前
     不可用"，对凑名单的枚举者没有价值（他要的是可用的活账号），而对被停用的专家本人是必须的指引。 */
  const LOGIN_FAIL = '账号或密码错误';
  if (!acc) {
    await decoyVerifyPassword(pwd);
    console.warn(`[login] 不存在的账号尝试登录：${login.slice(0, 32)}`);
    throw unauthorized(LOGIN_FAIL);
  }
  if (acc.status !== 'active') throw unauthorized('账号已停用，请联系管理员');
  if (acc.locked_until && acc.locked_until > nowStr()) throw unauthorized(`账号已临时锁定，请于 ${acc.locked_until.slice(0, 16)} 后重试`);
  if (!await verifyPasswordAsync(pwd, acc.password_salt, acc.password_hash)) {
    const lock = await recordLoginFail(acc);
    await audit(req, { action: 'auth.login_fail', objectType: 'account', objectId: acc.id, objectLabel: login, detail: { locked: !!lock } });
    throw unauthorized(lock ? `密码错误次数过多，账号已锁定 ${config.auth.lockMinutes} 分钟` : LOGIN_FAIL);
  }
  await clearLoginFail(acc);
  /* 口令到期：不在这里拒绝登录（那会让人以为是自己密码错了），而是把"必须更换"这件事
     写进账号并立刻作废身份缓存——界面那道强制改密闸随之生效。
     等保二级 8.1.4.1 要求鉴别信息定期更换：光有复杂度与"首登改一次"并不够，
     一个初始口令用三年仍然"合规"是说不通的。 */
  if (!acc.must_change_pwd && passwordExpired(acc.pwd_updated_at, config.auth.pwdMaxAgeDays)) {
    await db.run('UPDATE account SET must_change_pwd = 1 WHERE id = ?', [acc.id]);
    acc.must_change_pwd = 1;
    invalidateAccountCache(acc.id);
    await audit(req, { action: 'auth.password_expired', objectType: 'account', objectId: acc.id, objectLabel: acc.name });
  }
  setSession(res, acc);
  await audit(req, { action: 'auth.login', objectType: 'account', objectId: acc.id, objectLabel: acc.name });
  const profile = acc.role === 'expert' ? await db.get('SELECT org_name, discipline FROM expert_profile WHERE account_id = ?', [acc.id]) : null;
  ok(res, { user: { id: acc.id, name: acc.name, login_name: acc.login_name, role: acc.role, must_change_pwd: !!acc.must_change_pwd, org_name: profile?.org_name || null },
    enforce_pwd_change: config.auth.enforcePwdChange });
}));

r.post('/logout', h(async (req, res) => {
  if (req.account) await audit(req, { action: 'auth.logout', objectType: 'account', objectId: req.account.id, objectLabel: req.account.name });
  clearSession(res);
  ok(res);
}));

r.get('/me', h(async (req, res) => {
  if (!req.account) return ok(res, { user: null, enforce_pwd_change: config.auth.enforcePwdChange });
  const acc = req.account;
  const profile = acc.role === 'expert' ? await db.get('SELECT org_name, discipline FROM expert_profile WHERE account_id = ?', [acc.id]) : null;
  const pending = acc.role === 'expert'
    ? await db.get("SELECT COUNT(*) AS c FROM assign_task WHERE expert_id = ? AND active_key IS NOT NULL AND status IN ('pending','in_progress','needs_recheck')", [acc.id])
    : null;
  /* 管理员每次取身份时按事实推进其管辖届次，并算出仍需人工处理的待办；
     超级管理员处理全库，部门管理员只处理管辖范围；专家侧不触发写库。 */
  const management = ['admin', 'department_admin'].includes(acc.role);
  const scope = management ? await adminScope(acc) : null;
  let adminTasks = [], autoAdvanced = [];
  if (management) {
    autoAdvanced = await autoAdvanceAll(scope.batchIds);
    adminTasks = await adminMaintenance(scope.batchIds);
  }
  /* 未读提醒数：只做计数、不改 read_at —— 拉角标不能把提醒"读掉" */
  const unread = acc.role === 'expert'
    ? await db.get('SELECT COUNT(*) AS c FROM reminder WHERE expert_id = ? AND read_at IS NULL', [acc.id])
    : null;
  ok(res, {
    /* 改密闸开不开由服务端一处判定并随身份下发：界面不许自己猜、也不许数"第几次登录" */
    enforce_pwd_change: config.auth.enforcePwdChange,
    user: { id: acc.id, name: acc.name, login_name: acc.login_name, role: acc.role, department_name: acc.department_name || null,
      must_change_pwd: !!acc.must_change_pwd, org_name: profile?.org_name, discipline: profile?.discipline },
    pending_count: pending?.c || 0,
    reminder_unread: unread?.c || 0,
    admin_tasks: adminTasks,
    auto_advanced: autoAdvanced,
    managed_batch_ids: scope ? scope.batchIds : [],
    batches: acc.role === 'expert'
      ? await db.all('SELECT DISTINCT b.id, b.name, b.year, b.review_end, b.review_type_code FROM batch b JOIN assign_task t ON t.batch_id = b.id WHERE t.expert_id = ? AND t.active_key IS NOT NULL ORDER BY b.year DESC', [acc.id])
      : scope.all
        ? await db.all('SELECT id, name, year, status, review_start, review_end, review_type_code FROM batch ORDER BY year DESC, created_at DESC')
        : scope.batchIds.length
          ? await db.all('SELECT id, name, year, status, review_start, review_end, review_type_code FROM batch WHERE id IN (' + scope.batchIds.map(() => '?').join(',') + ') ORDER BY year DESC, created_at DESC', scope.batchIds)
          : [],
  });
}));

r.post('/password', requireRole(), h(async (req, res) => {
  const { old_password: oldPwd, new_password: newPwd } = req.body || {};
  const acc = await db.get('SELECT * FROM account WHERE id = ?', [req.account.id]);
  if (!acc) throw notFound('账号不存在');
  if (!await verifyPasswordAsync(oldPwd || '', acc.password_salt, acc.password_hash)) throw badRequest('原密码不正确');
  const why = checkPasswordPolicy(newPwd);
  if (why) throw badRequest(why);
  if (String(newPwd) === String(oldPwd)) throw badRequest('新密码不能与原密码相同');
  const { salt, hash } = await hashPasswordAsync(newPwd);
  const changedAt = nowStr();
  // 自行改密后清空可解密副本：管理员此后看不到本账号密码
  /* N-8：缓存失效必须放在 UPDATE **之后**。先失效再 await UPDATE 的话，让出事件循环期间
     并发请求会把旧行写回缓存，随后带新口令版本的新票据与缓存里的旧行一比就被判改密——
     "刚改完密就被踢"约一个缓存 TTL。改密本身立刻吊销旧票据靠的是 pwd_updated_at 入库，顺序不影响它。 */
  await db.run('UPDATE account SET password_hash = ?, password_salt = ?, pwd_enc = NULL, must_change_pwd = 0, pwd_updated_at = ?, updated_at = ? WHERE id = ?',
    [hash, salt, changedAt, changedAt, acc.id]);
  invalidateAccountCache(acc.id);        // 首登改密后 must_change_pwd 变假，缓存必须立刻作废
  await audit(req, { action: 'auth.change_password', objectType: 'account', objectId: acc.id, objectLabel: acc.name });
  /* H3：给当前请求重签会话时必须带上新口令版本；若沿用 UPDATE 之前的 pwd_updated_at，
     新票据会带着旧版本，下一次请求与库里一比就被判为改密、立刻要求重登录。
     其他设备的旧票据仍带旧版本，自然被 currentAccount 拦下。 */
  setSession(res, { ...acc, must_change_pwd: 0, pwd_updated_at: changedAt });
  ok(res, { password_hidden_from_admin: true });
}));

export default r;
