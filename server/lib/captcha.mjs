import crypto from 'node:crypto';
import config from '../config.mjs';
import { nowStr, addMinutes, safeEq, hmac } from './util.mjs';
import { signToken, verifyToken } from './auth.mjs';

/**
 * 图形验证码：登录前置的一道人工闸，**渐进式**——同一个账号累计失败到
 * LOGIN_CAPTCHA_AFTER_FAILS（默认 2）次之后才开始要求填，正常登录的人一辈子看不到这个框。
 * 挡的是"意外的高并发登录请求"（脚本误跑、页面卡住时反复点登录），不是定向破解。
 *
 * 为什么用「自包含签名票据」而不是库表或进程内存：
 * 本系统的登录状态本来就用同一套 HMAC 票据（AUTH_SECRET + 轮换期旧密钥），
 * 云托管是多实例且实例会被随时回收——验证码若存在某一个进程的内存里，
 * 管理员在 A 实例拿的码提交到 B 实例就永远错，表现为"验证码时时对时错"这种最难查的故障；
 * 存库则要为一串 5 分钟就作废的临时数据引入 GC 与写压力。票据把答案的摘要（带服务端密钥的 HMAC）与过期时刻签在一起，
 * 任何实例都能独立验，进程重启与实例增减都不影响正在输验证码的人。
 *
 * 票据里**只有答案的摘要**（HMAC，带服务端密钥与一次性 salt），没有明文答案；图片是 SVG 文本，
 * 人眼能读、程序也能读——这是图形验证码固有的性质，不是缺陷。它的价值在于把
 * "脚本随手打一万次登录请求"的成本抬到必须先做图像识别，用来挡用户说的"意外高并发登录"，
 * 不打算也不宣称能挡住专门针对某个人资产的定向破解（那种要靠限次、锁定与网络侧防护）。
 */

/** 去掉易混字符：0/O、1/I/L、2/Z、5/S、8/B —— 让专家在手机上也能一次填对 */
const ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';
const CODE_LEN = 4;

/**
 * 取随机整数：`randInt(n)` 是 [0, n)，`randInt(min, max)` 是 [min, max)。
 * 写成兼容两种调用是因为 crypto.randomInt 自己就这两种形态——
 * 只按双参实现的话，`randInt(ALPHABET.length)` 会被当成 max 而 min 落到 0 以下，
 * 传 (0, 0) 还会当场抛 ERR_OUT_OF_RANGE（第一次自证就是在这里炸的）。
 */
const randInt = (a, b) => (b === undefined ? crypto.randomInt(a) : crypto.randomInt(a, b));
/** 只取十六进制的前若干位做展示色，保证落在可读的深色系里（不用纯黑也不用浅色） */
const darkColor = () => {
  const c = () => randInt(40, 110).toString(16).padStart(2, '0');
  return `#${c()}${c()}${c()}`;
};

/**
 * 生成答案与配套的 SVG 图。
 * 每个字符单独成 <text> 并带随机位置/旋转/字重，再加干扰线与噪点——
 * 顺序就是答案顺序，所以自检脚本可以像人眼一样把它读出来（见 scripts/check-captcha.mjs 的说明）。
 */
export function newChallenge() {
  let text = '';
  for (let i = 0; i < CODE_LEN; i++) text += ALPHABET[randInt(ALPHABET.length)];
  const w = 132, h = 44;
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="登录验证码">`);
  parts.push(`<rect width="${w}" height="${h}" fill="#f2f5fa"/>`);
  // 干扰线：先画在字下面，不压住笔画
  for (let i = 0; i < 3; i++) {
    parts.push(`<line x1="${randInt(0, 20)}" y1="${randInt(2, h)}" x2="${w - randInt(0, 20)}" y2="${randInt(2, h)}" stroke="${darkColor()}" stroke-opacity="0.28" stroke-width="1"/>`);
  }
  const step = (w - 22) / CODE_LEN;
  for (let i = 0; i < CODE_LEN; i++) {
    const x = 10 + i * step + randInt(-2, 3);
    const y = 30 + randInt(-3, 4);
    const rot = randInt(-16, 17);
    parts.push(`<text x="${x.toFixed(1)}" y="${y}" font-family="Verdana,DejaVu Sans,sans-serif" font-size="${22 + randInt(0, 4)}" font-weight="700" fill="${darkColor()}" transform="rotate(${rot} ${x.toFixed(1)} ${y})">${text[i]}</text>`);
  }
  for (let i = 0; i < 22; i++) {
    parts.push(`<circle cx="${randInt(0, w)}" cy="${randInt(0, h)}" r="${(randInt(0, 10) / 10 + 0.4).toFixed(1)}" fill="${darkColor()}" fill-opacity="0.2"/>`);
  }
  parts.push('</svg>');
  return { text, svg: parts.join('') };
}

/**
 * 一步生成一张码：答案 + SVG + 配套票据。
 * 票据里签的是**答案的摘要（HMAC，带服务端密钥与一次性 salt，见下方 answerDigest）**
 * 与过期时刻，绝不签明文——票据要经浏览器往返，签明文等于把答案再发一遍。
 * 带一次性 salt 是为了让同一串答案的两次签发得到不同票据，
 * 否则攻击者可以拿两张票据做字节比较反推"这两次的码一样"，白送一条信息。
 *
 * 票据还签上**这个账号名**（`bindCaptchaName`）：不绑的话，一张解开的码在 TTL 内
 * 可以喂给任意多个账号——"解一次、打一批"，而"要不要验证码"恰恰是按账号累计的，
 * 这道闸就只剩第一次解码的成本。绑了账号名之后，换账号必须换码。
 * 归一到 trim+小写，与账号查库的口径一致；不归一的话 `WGJ1001` 与 `wgj1001` 就能绕开绑定。
 */
export const bindCaptchaName = name => String(name || '').trim().toLowerCase().slice(0, 64);

export function create(loginName) {
  const { text, svg } = newChallenge();
  const ttl = config.captcha.ttlSeconds;
  const exp = addMinutes(nowStr(), ttl / 60);
  const salt = crypto.randomBytes(8).toString('hex');
  return {
    text, svg,
    token: signToken({ c: answerDigest(salt, text), exp, n: salt, u: bindCaptchaName(loginName) }),
    expires_at: exp, expires_in: ttl,
  };
}

/**
 * 答案摘要：**必须带服务端密钥**（HMAC），不能用裸 SHA-256。
 * 这条曾经是真的漏洞：票据是公开的、salt 也写在票据里，
 * 用裸哈希的话任何人拿一张票据就能**离线**枚举 30^4≈81 万种答案（一次 sha256 微秒级，
 * 全部算完不到一秒），算出正确码后再在线提交——验证码形同虚设。
 * 换成 HMAC（密钥 = AUTH_SECRET + 一次性 salt）之后，离线枚举需要先拿到服务端密钥，
 * 而拿得到密钥的人本来就能自己签票据，这条路径不再是弱点。
 * 仍然是自包含的：验算只需要服务端密钥本身，不需要任何共享存储，多实例与实例回收照旧不受影响。
 */
function answerDigest(salt, text) {
  return hmac(`${config.auth.secret}|${salt}`, String(text || '').toUpperCase());
}

/**
 * 校验：返回 'ok' | 'missing' | 'bad' | 'expired'，调用方按状态给不同中文提示。
 * 注意比较的是**答案摘要**且走 safeEq（常量时间），不把明文答案带进任何日志或响应。
 * 第三个参数是本次登录要用的账号名：票据绑的就是它，跨账号使用一律判 'bad'
 * （提示语沿用"验证码不正确，请换一张"，不解释为什么，免得又变成一条可用信号）。
 */
export function verify(token, answer, loginName) {
  const given = String(answer || '').trim();
  if (!token || !given) return 'missing';
  const p = verifyToken(token);
  if (!p || !p.c || !p.exp || !p.n) return 'bad';
  if (p.exp < nowStr()) return 'expired';
  if (bindCaptchaName(p.u) !== bindCaptchaName(loginName)) return 'bad';
  return safeEq(p.c, answerDigest(p.n, given)) ? 'ok' : 'bad';
}

/** 图片以 data URI 下发：前端只把它塞进 <img src>，不碰 innerHTML（项目有 XSS 护栏） */
export const svgDataUri = svg => `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;

/**
 * 渐进式的判据：同一个账号累计失败到 afterFails 次之后，才开始要求验证码。
 * 默认 2 次——一次是"看错自己工号"的正常人，两次还是错就更像脚本或有人在试；
 * 专家与管理员在正常登录时根本不会看到这个框，"不影响正常用户体验"这条就靠它兜住。
 * afterFails=0 是有效值（等于每次都要）；开关关掉时一律不必（本机开发默认如此）。
 * @param {number} failedCount account.failed_count，账号不存在时按 0 传
 */
export const requiredFor = failedCount => config.captcha.enabled
  && Number(failedCount || 0) >= config.captcha.afterFails;

/** 供接口与自检回读当前口径，避免"代码里一个数、文档里另一个数" */
export const captchaPolicy = () => ({
  enabled: config.captcha.enabled,
  mode: 'progressive',
  after_fails: config.captcha.afterFails,
  ttl_seconds: config.captcha.ttlSeconds,
  code_length: CODE_LEN,
});

export default { create, newChallenge, verify, svgDataUri, captchaPolicy, requiredFor };
