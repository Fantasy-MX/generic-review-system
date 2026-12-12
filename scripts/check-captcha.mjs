/**
 * 登录图形验证码专项自检（任务 #100–#103 + #107 的回归锁）
 *
 * 覆盖两件事，缺一不可：
 *   ① 这道闸本身是对的：票据自包含、答案摘要必须带服务端密钥（裸哈希能被离线枚举，是本轮改掉的真实漏洞）、
 *      过期/篡改/错填一律拒、被拒的验证码**不消耗**"密码错误锁定"配额（否则错码就能锁人）、
 *      默认值按环境分流且不许被空值静默关掉。
 *   ② 渐进式（#107）：同一个账号累计失败到 LOGIN_CAPTCHA_AFTER_FAILS（默认 2）次才开始要验证码。
 *      正常人一次填对密码就永远看不到这个框——这条不测，"不影响正常用户体验"就只是句口号。
 *
 * 跑法用的是**线上默认口径**（开启 + 阈值 2），要测"每次都填"的老路径就把阈值降到 0 再验一遍。
 *
 * 用法：npm run test:captcha
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-captcha-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'cap.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUDIT_FALLBACK_FILE = path.join(TMP, 'audit-fallback.jsonl');
process.env.AUTH_SECRET = 'cap-test-secret-0123456789';
/* 本机默认是关的（四十多处回归要打登录接口），这里显式打开才能测到开启路径；
   阈值不填 = 用线上默认的 2，本脚本大半篇幅就是在测这个 2 的两侧 */
process.env.LOGIN_CAPTCHA = 'on';
process.env.LOGIN_CAPTCHA_TTL_SECONDS = '300';
delete process.env.LOGIN_CAPTCHA_AFTER_FAILS;
process.env.PORT = String(19300 + (process.pid % 200));

let passed = 0, failed = 0;
const ok = (name, cond, info = '') => {
  cond ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' ' + info : ''}`))
    : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + info : ''}`));
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const read = p => fs.readFileSync(path.resolve(import.meta.dirname, '..', p), 'utf8');
const outside = p => !path.resolve(p).startsWith(path.resolve(TMP));

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const { requiredFor, captchaPolicy, create: capCreate, verify: capVerify, bindCaptchaName } = await import('../server/lib/captcha.mjs');
const { signToken } = await import('../server/lib/auth.mjs');
const { hmac, nowStr, addMinutes } = await import('../server/lib/util.mjs');
const { runtimeStats } = await import('../server/lib/metrics.mjs');
const salt2 = 'cafebabe00112233';      // 离线枚举那条断言用的一次性 salt（固定值，便于复现）

if (outside(config.db.file) || outside(config.storage.dir)) {
  console.error('\n\x1b[31m✗ 安全闸：验证码自检的库或存储不在临时目录内，已中止\x1b[0m');
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;

async function req(method, p, body) {
  const res = await fetch(BASE + p, {
    method, headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null), cookie: res.headers.getSetCookie?.()[0] || '' };
}
const ADMIN = { login_name: 'admin', password: 'Admin@2026' };
/** 取码：带 login_name 才会得到"这个账号要不要填"的判定 */
const capGet = name => req('GET', '/api/auth/captcha' + (name ? `?login_name=${encodeURIComponent(name)}` : ''));
const failCount = async name => Number((await db.get('SELECT failed_count FROM account WHERE login_name = ?', [name]))?.failed_count ?? -1);
/** 把某个账号"喂"到该填验证码：连错 N 次密码（阈值之前不需要验证码，这条路一定走得通） */
async function arm(name, times = config.captcha.afterFails) {
  for (let i = 0; i < times; i++) await req('POST', '/api/auth/login', { login_name: name, password: 'Wrong@Nope-1' });
  return failCount(name);
}

/* ================= A 默认值按环境分流 ================= */
head('A. 默认值：生产开、本机关，阈值默认 2 且不许被空值关掉');
{
  /* 用子进程真读一次 config，而不是在这里抄一遍判断逻辑：
     默认值这件事一旦被测试"复述"，改掉 config.mjs 的人就测不出自己改了什么 */
  const probe = (env) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      "const c=(await import('./server/config.mjs')).default; console.log(JSON.stringify({"
      + 'env:c.env,on:c.captcha.enabled,ttl:c.captcha.ttlSeconds,after:c.captcha.afterFails,'
      + 'backup_enabled:c.backup.enabled,backup_include:c.backup.includeMaterials,compress:c.http.compressStatic}));'],
      { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, ALLOW_UNSAFE_NODE: '1', AUTH_SECRET: 'probe-secret-0123456789', ...env }, encoding: 'utf8' });
    try { return JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { return { parse_error: r.stdout + r.stderr }; }
  };
  const prod = probe({ NODE_ENV: 'production', LOGIN_CAPTCHA: '' });
  const loc = probe({ NODE_ENV: 'local', LOGIN_CAPTCHA: '' });
  const forced = probe({ NODE_ENV: 'local', LOGIN_CAPTCHA: 'on' });
  const off = probe({ NODE_ENV: 'production', LOGIN_CAPTCHA: 'off' });
  ok('生产（NODE_ENV=production）默认开启验证码', prod.on === true, JSON.stringify(prod));
  /* 上面这条曾经失败，而且失败得值钱：探针传的是空值（`LOGIN_CAPTCHA=`），
     而 .env.example 与云托管控制台里"留一行没填"才是常态。旧 bool() 把空串当假，
     "默认开启"于是变成"照着模板填就关闭"。现在所有默认为真的开关一律走 boolEnv：空值回默认。 */
  const blank = probe({ NODE_ENV: 'production', BACKUP_ENABLED: '', COMPRESS_STATIC: '', BACKUP_INCLUDE_MATERIALS: '', LOGIN_CAPTCHA: '', LOGIN_CAPTCHA_AFTER_FAILS: '' });
  ok('本机开发默认关闭，自动化回归才不必每次读图（部署文档要求生产用 production）', loc.on === false, JSON.stringify(loc));
  ok('本机可以显式打开做验收（本脚本正是这么跑的）', forced.on === true, JSON.stringify(forced));
  ok('生产也可以显式关（排障用），但开关只认这一个环境变量', off.on === false, JSON.stringify(off));
  ok('默认为真的三个开关都不许被空值关掉（登录验证码 / 每日备份 / 静态压缩）',
    blank.on === true && blank.backup_enabled === true && blank.compress === true,
    JSON.stringify(blank));
  /**
   * 「备份含材料」这一条 2026-10-20 由需求方定为**默认不含**，所以它现在属于"默认为假"的开关：
   * 空值必须回默认（false），既不许被当成"没填就等于打开"，也不许反过来变成"填了 false 也拦不住"。
   * 单独一条断言盯着，是因为这个开关的默认值直接决定单机盘每天被写几百 MB 还是几十 MB。
   */
  ok('备份默认不含材料：空值回"关"，显式 on 才开（需求方 2026-10-20 定的出厂口径）',
    blank.backup_include === false
    && probe({ NODE_ENV: 'production', BACKUP_INCLUDE_MATERIALS: 'off' }).backup_include === false
    && probe({ NODE_ENV: 'production', BACKUP_INCLUDE_MATERIALS: 'on' }).backup_include === true,
    JSON.stringify(blank));
  ok('阈值默认 2：空值同样回默认，不是回 0（回 0 等于每次都填，正好毁掉渐进式的意义）',
    prod.after === 2 && blank.after === 2, JSON.stringify({ prod: prod.after, blank: blank.after }));
  const negativeThreshold = probe({ LOGIN_CAPTCHA_AFTER_FAILS: '-3' });
  ok('阈值可以显式设 0；负数明确拒绝启动，不静默改成 0',
    probe({ LOGIN_CAPTCHA_AFTER_FAILS: '0' }).after === 0 && negativeThreshold.after === undefined
    && /LOGIN_CAPTCHA_AFTER_FAILS/.test(negativeThreshold.parse_error || ''), JSON.stringify(negativeThreshold));
  const dirtyThreshold = probe({ LOGIN_CAPTCHA_AFTER_FAILS: 'abc' });
  ok('阈值填进非数字时明确拒绝启动，不静默回默认',
    dirtyThreshold.after === undefined && /LOGIN_CAPTCHA_AFTER_FAILS/.test(dirtyThreshold.parse_error || ''), JSON.stringify(dirtyThreshold));
  ok('有效期下限锁 60 秒、默认 300 秒', config.captcha.ttlSeconds === 300 && probe({ NODE_ENV: 'local', LOGIN_CAPTCHA_TTL_SECONDS: '1' }).ttl === 60);
  ok('本进程内确实是开启状态、阈值 2（否则下面全部断言都是在测关闭路径）',
    config.captcha.enabled === true && config.captcha.afterFails === 2);
  /* 漏配 NODE_ENV 不等于"退回本机调试"。这一条是真实风险：云托管上少写一行，
     系统会以 local 身份跑起来——用仓库里的开发默认密钥、验证码默认关、Cookie 不带 Secure、
     `/api/auth/captcha` 还把答案明文下发。现在"是不是本机"要看旁证。 */
  const probe2 = (set, del = []) => {
    const env = { ...process.env, ALLOW_UNSAFE_NODE: '1', AUTH_SECRET: 'probe-secret-0123456789' };
    /* NODE_ENV 与 LOGIN_CAPTCHA 一律先抹掉：本脚本自己是在"LOGIN_CAPTCHA=on 的 local 环境"里跑的，
       不清干净的话探针测的是"继承来的开关"而不是 config 的默认判定。 */
    for (const k of ['NODE_ENV', 'PUBLIC_BASE_URL', 'LOGIN_CAPTCHA', ...del]) delete env[k];
    for (const [k, v] of Object.entries(set)) env[k] = v;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      "const c=(await import('./server/config.mjs')).default; console.log(JSON.stringify({env:c.env,on:c.captcha.enabled}));"],
      { cwd: path.resolve(import.meta.dirname, '..'), env, encoding: 'utf8' });
    try { return { ...JSON.parse(String(r.stdout).trim().split('\n').pop()), code: r.status, err: String(r.stderr || '') }; }
    catch { return { env: null, code: r.status, err: String(r.stderr || '') }; }
  };
  const inferred = probe2({ PUBLIC_BASE_URL: 'https://demo.ab1234.tcloudbaseapp.com' });
  ok('漏配 NODE_ENV 但有对外域名 → 按 production 判定，验证码默认开启（不再静默降级）',
    inferred.env === 'production' && inferred.on === true, JSON.stringify(inferred));
  const badPort = probe2({ PORT: 'not-a-port' });
  ok('非法端口在配置加载时直接拒绝，不静默回退默认值',
    badPort.code !== 0 && /PORT/.test(badPort.err), JSON.stringify(badPort));
  const node25 = spawnSync(process.execPath, ['--input-type=module', '-e',
    "Object.defineProperty(process.versions, 'node', { value: '25.0.0' }); await import('./server/config.mjs');"],
    { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production', AUTH_SECRET: 'probe-secret-0123456789', ALLOW_UNSAFE_NODE: '' } });
  ok('Node 25 不在 engines 支持范围内，生产配置直接拒绝',
    node25.status !== 0 && /不在官方修复线/.test(String(node25.stderr || '')), String(node25.stderr || '').split('\n')[0]);
  /* 材料走对象存储也是旁证。这里必须连桶与区域一起给：config 对"cloudbase 却没配桶"是拒绝启动的
     （写到哪个桶都说不清时不许退回本地），所以判不出 env 而不是判不出部署身份。 */
  const cosSignal = probe2({ STORAGE_DRIVER: 'cloudbase', COS_BUCKET: 'demo-1234', COS_REGION: 'ap-guangzhou' });
  ok('STORAGE_DRIVER=cloudbase 同样算部署旁证', cosSignal.env === 'production', JSON.stringify(cosSignal));
  const noSecret = probe2({ PUBLIC_BASE_URL: 'https://demo.ab1234.tcloudbaseapp.com' }, ['AUTH_SECRET']);
  ok('这种状态下不配 AUTH_SECRET 直接拒绝启动（宁可起不来，不带病上线）',
    noSecret.code !== 0 && /AUTH_SECRET/.test(noSecret.err),
    (noSecret.err || '').split('\n').find(l => /AUTH_SECRET/.test(l))?.trim().slice(0, 76) || JSON.stringify(noSecret));
  const pure = probe2({});
  ok('未显式 local（即使无旁证）也按 production 起步，验证码默认开启',
    pure.env === 'production' && pure.code === 0 && pure.on === true, JSON.stringify({ env: pure.env, on: pure.on, code: pure.code }));
  ok('captchaPolicy 把口径原样说出去（界面与自检读同一份，不各写一份）',
    captchaPolicy().after_fails === 2 && captchaPolicy().mode === 'progressive' && captchaPolicy().enabled === true,
    JSON.stringify(captchaPolicy()));
}

/* ================= B 判据本身 ================= */
head('B. requiredFor：什么时候才开始要验证码');
{
  ok('开关开着：失败次数够才要（1<2 不要，2 与 3 都要）',
    requiredFor(0) === false && requiredFor(1) === false && requiredFor(2) === true && requiredFor(7) === true);
  ok('账号不存在按 0 次算——不存在的名字与刚建好的名字一样不该先看到验证码',
    requiredFor(undefined) === false && requiredFor(null) === false && requiredFor(NaN) === false);
  const before = config.captcha.enabled;
  config.captcha.enabled = false;
  ok('开关一关，无论错多少次都不该要（本机关闭即回到原路径，回归脚本才走得动）',
    requiredFor(99) === false, '已恢复');
  config.captcha.enabled = before;
  ok('恢复开启（这条改全局配置只在本进程内，测完必须还原）', config.captcha.enabled === true && requiredFor(2) === true);
}

/* ================= C 正常人不该看到框 ================= */
head('C. 渐进式的第一件事：一次填对密码的人，界面上没有这一行');
{
  const anon = await capGet();
  ok('不带账号名来问：enabled=true 但 required=false，且不发票据（没名字就无从判断）',
    anon.status === 200 && anon.data.enabled === true && anon.data.required === false && !anon.data.token && !anon.data.image,
    JSON.stringify(anon.data));
  const fresh = await capGet('admin');
  ok('刚建好、还没失手的账号：required=false',
    fresh.data.required === false && Number(fresh.data.after_fails) === 2 && !fresh.data.token, JSON.stringify(fresh.data));
  const ghost = await capGet('zh_jiang_bu_cun_zai');
  ok('查无此名：同样 required=false（不存在的名字不该拿到与真人不同的信号）',
    ghost.status === 200 && ghost.data.required === false && !ghost.data.token);
  const plain = await req('POST', '/api/auth/login', { ...ADMIN });
  ok('没失手过的账号：不带验证码一次登录成功（正常路径一行额外操作都没有）',
    plain.status === 200 && plain.data.user?.role === 'admin' && /grs_sid=/.test(plain.cookie),
    `${plain.status} ${plain.data?.message || ''}`);
}

/* ================= D 失手两次之后 ================= */
head('D. 连错两次：闸落下来，之后必须先看图');
{
  ok('登录失败两次后库里的连续失败数是 2（阈值就是读这个数）', await arm('admin') === 2, `failed_count=${await failCount('admin')}`);
  const armed = await capGet('admin');
  ok('带着这个账号名再问：required=true，并给回票据与 SVG 图片',
    armed.data.required === true && !!armed.data.token && /^data:image\/svg\+xml;base64,/.test(armed.data.image) && armed.data.expires_in >= 60,
    `expires_in=${armed.data.expires_in}`);
  const svg = Buffer.from(armed.data.image.split(',')[1], 'base64').toString('utf8');
  ok('图片是合法 SVG 且逐字符可读（人眼与自检脚本都走同一条路径）',
    svg.startsWith('<svg') && (svg.match(/<text /g) || []).length === 4, `${(svg.match(/<text /g) || []).length} 个字符`);
  const payload = Buffer.from(armed.data.token.split('.')[0], 'base64url').toString('utf8');
  ok('票据里不含明文答案（只带摘要、过期时刻与一次性 salt）',
    !new RegExp(armed.data.answer).test(payload) && /"c":/.test(payload) && /"exp":/.test(payload), payload.slice(0, 46));
  ok('本机开发回 answer 供回归与验收使用，且这条例外只在本机生效',
    typeof armed.data.answer === 'string' && armed.data.answer.length === 4
    && /config\.env === 'local'/.test(read('server/modules/auth.routes.mjs')));
  const again = await capGet('admin');
  ok('两次取码的票据互不相同（同一答案也不会给出同一张票据）', again.data.token !== armed.data.token);

  const noAnswer = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: armed.data.token });
  ok('要填时不填 → 400 中文提示要输入', noAnswer.status === 400 && /请输入图中验证码/.test(String(noAnswer.data.message)), `${noAnswer.status} ${noAnswer.data.message}`);
  const noToken = await req('POST', '/api/auth/login', { ...ADMIN, captcha_answer: armed.data.answer });
  ok('要填时没票据（票据丢失/被清）→ 同样拒，不默认放行', noToken.status === 400 && /验证码/.test(String(noToken.data.message)), `${noToken.status}`);
  const wrong = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: armed.data.token, captcha_answer: 'QQQQ' });
  ok('填错验证码 → 400 并提示换一张', wrong.status === 400 && /验证码不正确/.test(String(wrong.data.message)), `${wrong.status} ${wrong.data.message}`);
  ok('验证码没过时绝不给"账号或密码错误"这种可枚举的差别（闸要挡的就是这个）',
    !/密码/.test(String(wrong.data.message || '')) && !/不存在/.test(String(wrong.data.message || '')));
  const tampered = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: armed.data.token.slice(0, -3) + 'aaa', captcha_answer: armed.data.answer });
  ok('票据被改过 → 拒（签名不对就是不作数）', tampered.status === 400 && /验证码/.test(String(tampered.data.message)), `${tampered.status}`);
  /* 手工签一张已过期的合法票据：走的是同一把密钥，签名有效但时间过了，
     这才是"过期"这条分支的真实入口（而不是拿错票据冒充过期） */
  const salt = 'deadbeefdeadbeef';
  const expiredToken = signToken({
    c: hmac(`${config.auth.secret}|${salt}`, armed.data.answer.toUpperCase()),
    exp: '2020-01-01 00:00:00', n: salt,
  });
  const expRes = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: expiredToken, captcha_answer: armed.data.answer });
  ok('过期票据 + 正确答案 → 400 并说明已过期（不是"不正确"）',
    expRes.status === 400 && /已过期/.test(String(expRes.data.message)), `${expRes.status} ${expRes.data.message}`);
  /* 这一条盯的是真实漏洞：摘要若不带服务端密钥（裸 SHA-256），
     任何人拿一张公开票据就能离线枚举 30^4 种答案算出正确码，再在线提交——闸等于没设。
     这里用"不带密钥的算法"签一张结构完全合法的票据，服务端必须认不出来。 */
  const offlineDigest = crypto.createHash('sha256').update(`${salt2}|${armed.data.answer.toUpperCase()}`).digest('hex').slice(0, 32);
  const offlineToken = signToken({ c: offlineDigest, exp: addMinutes(nowStr(), 5), n: salt2 });
  const offlineRes = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: offlineToken, captcha_answer: armed.data.answer });
  ok('答案摘要必须带服务端密钥：不带密钥算出的摘要（离线枚举的产物）一律不认',
    offlineRes.status === 400 && /验证码不正确/.test(String(offlineRes.data.message)), `${offlineRes.status} ${offlineRes.data.message}`);
  ok('源码里摘要走的是 hmac 而不是裸 createHash',
    /function answerDigest[\s\S]{0,220}hmac\(/.test(read('server/lib/captcha.mjs'))
    && !/function answerDigest[\s\S]{0,220}createHash/.test(read('server/lib/captcha.mjs')));
  const badPwd = await req('POST', '/api/auth/login', {
    login_name: 'admin', password: 'Wrong@Nope-9',
    captcha_token: (await capGet('admin')).data.token, captcha_answer: (await capGet('admin')).data.answer,
  });
  ok('两张不同票据的答案各自算：拿 A 的 token 配 B 的 answer 一样被拒',
    badPwd.status === 400 && /验证码/.test(String(badPwd.data.message)), `${badPwd.status} ${badPwd.data.message}`);
}

/* ================= E 不许把验证码当锁门工具 ================= */
head('E. 被拒的验证码不消耗"密码错误锁定"配额，也不灌审计');
{
  const base = await arm('admin');            // 确保仍处于"要填"状态，并拿到基线计数
  const auditBefore = Number((await db.get("SELECT COUNT(*) c FROM audit_log WHERE action='auth.login_fail'")).c);
  let all400 = true;
  for (let i = 0; i < 6; i++) {
    const c = await capGet('admin');
    const r = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: c.data.token, captcha_answer: 'XXXX' });
    if (r.status !== 400) { all400 = false; ok('连续错码六次都应停在 400', false, `第 ${i + 1} 次 ${r.status}`); break; }
  }
  ok('连续错码六次一律 400（没被当成密码错误累计）', all400);
  ok(`连续失败数仍是 ${base}，没被错码顶到 5 次触发锁定`, await failCount('admin') === base, `failed_count=${await failCount('admin')}`);
  const acc = await db.get("SELECT locked_until FROM account WHERE login_name = 'admin'");
  ok('该账号没有被锁定（错码这条路不该能把专家挡在门外）', !acc.locked_until, String(acc.locked_until || '空'));
  const c = await capGet('admin');
  const after = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: c.data.token, captcha_answer: c.data.answer });
  ok('错码六次之后，正确码 + 正确密码仍能登录', after.status === 200, `status=${after.status} ${after.data?.message || ''}`);
  ok('登录成功即清零连续失败数（下次登录又回到"不用填"的正常路径）',
    await failCount('admin') === 0 && (await capGet('admin')).data.required === false, `failed_count=${await failCount('admin')}`);
  const auditAfter = Number((await db.get("SELECT COUNT(*) c FROM audit_log WHERE action='auth.login_fail'")).c);
  ok('验证码被拒不写 audit_log（这条路无需凭据就能触发，写日志等于让人帮你灌库）',
    auditAfter === auditBefore, `auth.login_fail ${auditBefore}→${auditAfter}`);
  const hb = (await req('GET', '/api/health')).data;
  const rej = hb?.runtime?.captcha_rejected || {};
  ok('但计数要在健康检查里看得见（missing/bad/expired 分档）',
    (rej.bad || 0) >= 7 && (rej.missing || 0) >= 1 && rej.expired >= 1, JSON.stringify(rej));
  ok('runtimeStats 同样能直接读到这份计数', !!runtimeStats(() => ({})).captcha_rejected);
}

/* ================= F 答案的宽容度 ================= */
head('F. 要填的时候，填法不能为难人');
{
  await arm('admin');
  const lower = await capGet('admin');
  const okLower = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: lower.data.token, captcha_answer: lower.data.answer.toLowerCase() });
  ok('答案大小写不敏感（手机上输入不便，不该为难人）', okLower.status === 200, `${okLower.status} ${okLower.data?.message || ''}`);
  await arm('admin');
  const spaced = await capGet('admin');
  const okSpaced = await req('POST', '/api/auth/login', { ...ADMIN, captcha_token: spaced.data.token, captcha_answer: ` ${spaced.data.answer} ` });
  ok('答案前后空格自动去掉', okSpaced.status === 200, `${okSpaced.status} ${okSpaced.data?.message || ''}`);
}

/* ================= G 关闭开关与界面契约 ================= */
head('G. 开关与界面');
{
  const routes = read('server/modules/auth.routes.mjs');
  ok('要不要验证码只由 requiredForCaptcha 决定（没有第二处判断可以各写一套）',
    /requiredForCaptcha\(acc\?\.failed_count\)/.test(routes) && /requiredForCaptcha\(acc\?\.failed_count\)/.test(routes.match(/r\.get\('\/captcha'[\s\S]*?\}\)\);/)[0]));
  ok('判据本身带总开关：关了就一律不要（本机回归才不必每次读图）',
    /export const requiredFor = failedCount => config\.captcha\.enabled/.test(read('server/lib/captcha.mjs')));
  ok('验证码被拒仍然排在账号判定与密码校验之前抛出（先看图再看密码）',
    /if \(requiredForCaptcha\(acc\?\.failed_count\)\)[\s\S]{0,600}throw badRequest[\s\S]{0,900}if \(!acc\)[\s\S]*?await decoyVerifyPassword[\s\S]*?verifyPasswordAsync\(pwd/.test(routes));
  ok('账号查找只用来取失败次数，判定与返回顺序不变（不因为"先查库"把存在性先说出去）',
    /const acc = await db\.get\([\s\S]*?if \(requiredForCaptcha/.test(routes));
  ok('限次、锁定与登录留痕的代码一行没动', /recordLoginFail\(acc\)/.test(routes) && /clearLoginFail\(acc\)/.test(routes)
    && /action: 'auth\.login_fail'/.test(routes));
  const view = read('web/js/app.js');
  ok('界面：这一行的显隐只看服务端回的 required（前端自己不数次数）',
    /capRequired = !!d\.required/.test(view) && /showCap\(capRequired\)/.test(view));
  ok('界面：不 required 时把框整条藏起来并清空票据（不是留个空框让人猜）',
    /if \(!capRequired\) \{ capToken = ''/.test(view));
  ok('界面：问的是"这个账号"要不要填（带 login_name）', /\/api\/auth\/captcha' \+ \(name \? `\.login_name=/.test(view)
    || /login_name=\$\{encodeURIComponent\(name\)\}/.test(view));
  ok('界面：提交体带 token 与 answer（不是只在界面上画个框）',
    /captcha_token: capToken/.test(view) && /captcha_answer: capIn\.value\.trim\(\)/.test(view));
  ok('界面：每次登录失败后都重新问过服务端并换一张新码（刚跨阈值的那次也能立刻出现框）',
    /catch \(e\) \{[\s\S]*?await loadCap\(\);/.test(view));
  ok('界面：取票请求失败时按"要填"处理并保持可见（避免出现"服务端要、界面没框"的死循环）',
    /capRequired = capEnabled; showCap\(capRequired\)/.test(view));
}

/* ================= H 一张码只服务一个账号 ================= */
head('H. 票据绑定账号名：挡下"解一次码、打一批账号"');
{
  const a = capCreate('wgj1001');
  const b = capCreate('  WGJ1001  ');
  ok('同一账号名（trim + 小写归一后）签的票据各自可用',
    capVerify(a.token, a.text, 'wgj1001') === 'ok' && capVerify(b.token, b.text, 'WGJ1001') === 'ok');
  ok('答案对、账号不对 → 判"验证码不正确"（不解释为什么，免得又变成一条可用信号）',
    capVerify(a.token, a.text, 'admin') === 'bad' && capVerify(a.token, a.text, 'wgj1002') === 'bad');
  ok('不带账号名的裸票据不作数（防"先要一张空码再拿去配任意账号"）',
    capVerify(a.token, a.text, '') === 'bad' && bindCaptchaName(' WGJ1001 ') === 'wgj1001');
  const rt = read('server/modules/auth.routes.mjs');
  ok('签发与校验两头都带上账号名（只绑一头等于没绑）',
    /newCaptcha\(login\)/.test(rt) && /verifyCaptcha\(req\.body\?\.captcha_token, req\.body\?\.captcha_answer, login\)/.test(rt));
  ok('界面：账号名一改就重新取一张码（不让用户拿旧码撞一句看不懂的"不正确"）',
    /u\.addEventListener\('input', debounce\(\(\) => \{[\s\S]{0,220}capRequired && u\.value\.trim\(\) !== capForName[\s\S]{0,60}loadCap\(\);/.test(read('web/js/app.js')));
}

/* ================= I 登录失败不许当账号枚举器 ================= */
head('I. 登录失败文案不区分"账号不存在"与"密码错"（渐进式验证码留下的枚举旁路）');
{
  const NO_SUCH = 'not_a_real_account_zzz';
  const r1 = await req('POST', '/api/auth/login', { login_name: NO_SUCH, password: 'Any@Pass-123' });
  const r2 = await req('POST', '/api/auth/login', { login_name: 'admin', password: 'Wrong@Nope-9' });
  ok('不存在的账号与密码错的账号：状态码与文案完全一致',
    r1.status === 401 && r2.status === 401 && String(r1.data?.message) === String(r2.data?.message),
    `${r1.status}/${r2.status} 「${r1.data?.message}」vs「${r2.data?.message}」`);
  const rt2 = read('server/modules/auth.routes.mjs');
  /* 只看登录接口自己的函数体，并且先把注释剥掉：注释里写"账号不存在"是在解释为什么不说它，
     而断言要挡的是**真的把这四个字回给客户端**。登录以外的地方（如已鉴权的改密接口）
     回"账号不存在"不构成枚举旁路——能走到那里的请求已经带着有效会话了。 */
  /* 只看登录接口真正抛出去的文案：把 unauthorized/badRequest 的实参逐个取出来判，
     而不是对整段源码 grep——服务端日志里那句"不存在的账号尝试登录"正是要留的（运维看得见、
     客户端拿不到），拿 grep 一刀切会把这种"该留的记录"也当成违规。 */
  const loginBody = (rt2.match(/r\.post\('\/login'[\s\S]*?\n\}\)\);/) || [''])[0].replace(/\/\*[\s\S]*?\*\//g, '');
  const msgs = [...loginBody.matchAll(/(?:unauthorized|badRequest)\(\s*(`[^`]*`|'[^']*'|LOGIN_FAIL|[a-zA-Z_][\w.]*)/g)].map(m => m[1]);
  ok('这句话在源码里只有一个出处，且登录接口的响应文案里不出现"不存在"',
    /const LOGIN_FAIL = '账号或密码错误'/.test(rt2) && msgs.includes('LOGIN_FAIL') && !msgs.some(s => /不存在/.test(s)),
    `响应文案：${msgs.join(' | ') || '（未取到）'}`);
  ok('不存在的账号也做一次等价耗时的假校验（响应时间差不能成为第二条枚举旁路）',
    /await decoyVerifyPassword\(pwd\)/.test(rt2) && /export async function decoyVerifyPassword/.test(read('server/lib/auth.mjs')));
  const ghostAudit = Number((await db.get('SELECT COUNT(*) AS c FROM audit_log WHERE object_label = ?', [NO_SUCH]))?.c || 0);
  ok('不存在的账号不写审计（这条路无需凭据就能触发，写日志等于帮人灌库）', ghostAudit === 0, `audit_log=${ghostAudit}`);
  const ghostAcc = await db.get('SELECT * FROM account WHERE login_name = ?', [NO_SUCH]);
  ok('不存在的账号不会被顺手建出来，也没有失败计数与锁定可查', !ghostAcc);
  ok('刻意保留的两条区别只涉及"当前不可用"，不暴露可用账号名单',
    /账号已停用，请联系管理员/.test(rt2) && /账号已临时锁定/.test(rt2));
}

console.log(`\n登录验证码专项：${passed} 通过 / ${failed} 失败`);
server.close();
try { await drainDb(); } catch { /* 已关 */ }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
process.exit(failed ? 1 : 0);
