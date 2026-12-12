import config from './config.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { nowStr } from './lib/util.mjs';
import { createApp } from './app.mjs';
import { initDb, migrate, drainDb, startInstanceHeartbeat, stopInstanceHeartbeat } from './db/index.mjs';
import { bootstrap } from './db/bootstrap.mjs';
import { versionInfo } from './lib/version.mjs';
import { noteUnhandled } from './lib/metrics.mjs';
import { startBackupScheduler, stopBackupScheduler } from './services/backup-scheduler.mjs';
import { recoverStaleRuns, getPlan, findStaleSwap, staleSwapMessage } from './services/backup.mjs';

/* 异常处理器尽早安装：启动探测/迁移阶段的未捕获异常也必须留下可观测记录。 */
process.on('unhandledRejection', (reason) => {
  noteUnhandled('unhandledRejection', reason);
  console.error('[unhandled] 后台 Promise 失败（进程继续运行，健康检查 runtime.unhandled 可见）：', reason?.stack || reason);
});
/* 崩溃路径也要留得下证据。errors.mjs 承诺"每个 500 带编号、编号事后查得到"，
   而原先 uncaughtException 只打 stdout 就退出：随手 `node server/index.mjs` 起的服务
   没有输出重定向，那条崩溃在 logs/errors.log 与 recent_errors 里什么都不剩；
   内存队列里还没落盘的留痕与错误行也整批丢掉。这里补上：记账 → 有界排空 → 退出。 */
process.on('uncaughtException', async (err) => {
  noteUnhandled('uncaughtException', err);
  const trace = `crash-${Date.now().toString(36)}`;
  console.error(`[uncaught] 未捕获异常（编号 ${trace}），进程即将退出（由平台拉起）：`, err?.stack || err);
  try {
    const { recordError } = await import('./lib/metrics.mjs');
    recordError({ trace, method: '-', path: 'process://uncaughtException', status: 500,
      message: String(err?.message || err).slice(0, 400) });
  } catch { /* 记账失败不能挡住退出 */ }
  try {
    const { flushAudit } = await import('./lib/audit.mjs');
    const { flushErrorLog } = await import('./lib/metrics.mjs');
    /* 只给 1 秒：崩溃后进程随时可能被平台强杀，排空是尽力而为，不能变成永不退出 */
    await Promise.race([Promise.allSettled([flushAudit(), flushErrorLog()]), new Promise(r => setTimeout(r, 1000))]);
  } catch { /* 同上 */ }
  process.exit(1);
});

/* 拒绝启动的三类原因都要在退出前落一份文件。
   为什么非要落盘：systemd 之外随手 `node server/index.mjs` 起的服务没有输出重定向，
   而这三条恰好都是"起不来但没人知道为什么"的那类——凌晨误改一行 `.env`，
   早上看到的就是"访问不了"，而不是"缺 ADMIN_INIT_PASSWORD"。journalctl 也不一定有人去翻。 */
const noteStartup = (kind, text) => {
  try {
    const file = path.join(path.dirname(config.errorLog.file), 'startup.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${nowStr()} [${kind}] ${text}\n`);
  } catch { /* 落盘失败不能改变"要不要启动"的判定 */ }
};

/* 这道闸必须排在任何建库动作之前（createApp 里就会 initDb）：
   上一次回退如果在"把当前库文件挪进隔离区、换上快照"中间被打断，原位是空的，
   而 node:sqlite 会默默建一个空库——健康检查一片绿、管理员能登录、数据看着全没了。 */
let staleSwap = null;
try { staleSwap = findStaleSwap(); }
catch (e) {
  console.error(`\n[backup] ${e.message}\n`);
  noteStartup('refused', e.message);
  process.exit(1);
}
if (staleSwap && !staleSwap.completed) {
  const reason = staleSwapMessage(staleSwap);
  console.error(`\n[backup] ${reason}\n`);
  noteStartup('refused', `隔离区残留未收台：${reason}`);
  process.exit(1);
}
if (staleSwap?.completed) {
  const reason = `恢复已完成但隔离区仍有残留：${staleSwap.dir}。当前库内作业已确认完成，本次允许启动；请人工清理该目录。`;
  console.warn(`\n[backup] ${reason}\n`);
  noteStartup('warn', reason);
}

const app = await createApp();
await initDb();
await migrate();                                  // 幂等：IF NOT EXISTS
const boot = await bootstrap();                  // 首次运行自动创建管理员账号 + 跑该跑的数据升级
if (boot.admin.refused) {
  console.error(`\n[启动被拒绝] ${boot.admin.reason}\n`);
  noteStartup('refused', boot.admin.reason);
  process.exit(1);
}
/**
 * 生产形态非 https 启动是一道刻意设的闸，不是嫌麻烦。
 * 设它的原因是**传输保密性**：口令与签名会话在 http 上就是明文，任何一跳都能看、能改；
 * 等保二级"安全通信网络·传输保密性"这一条要落地，入口只能是 https。
 * 顺带说明这里的判定顺序：`setSession` 的 `Secure` 是**按对外协议判定的**（`lib/auth.mjs`，
 * 不是按环境名），所以"http 生产"在代码里并不会出现"Cookie 存不住"的坏法——真正坏的是明文传输。
 * 早期版本 `Secure` 只看环境名，那时"登录返回 200、下一步就没身份"（看着像点了没反应）确实是切了
 * production 又没装证书的表现，也是这道闸最早的动机；那一段已经改协议联动，别再按旧说法解释它。
 * 证书没配好之前就切 production 的人，需要的是一条说得出原因与解法的拒绝，而不是一个用不了的网站。
 * 确实要在内网用 IP 临时验收时，显式设 `REQUIRE_HTTPS_IN_PRODUCTION=off` 放行，
 * 放行会在启动横幅里留一条告警，不把"能起来"当成"配好了"。
 */
if (config.env === 'production' && !config.publicUrlIsHttps && config.requireHttpsInProduction) {
  const reason = '生产环境（NODE_ENV=production）的 PUBLIC_BASE_URL 不是 https，启动被拒绝：'
    + `当前是「${config.publicBaseUrl}」。口令与会话在这种地址上都是明文传输（等保要的"传输保密性"落不了地），`
    + '而且明文 http 上签名 Cookie 也没有任何保密性可言。两种解法：'
    + '① 先给域名装好证书、把 PUBLIC_BASE_URL 改成 https://… 再启动（推荐，部署文档第 7 步）；'
    + '② 只是内网临时验收，就显式设 REQUIRE_HTTPS_IN_PRODUCTION=off——此时会话 Cookie 不再带 Secure（`Secure` 按对外协议判定，'
    + '不看环境名），http 下也能正常登录，但那是明文，只能用于临时验收且不得对外。';
  console.error(`\n[启动被拒绝] ${reason}\n`);
  noteStartup('refused', reason);
  process.exit(1);
}
if (config.env === 'production' && !config.publicUrlIsHttps) {
  console.warn(`\n[告警] 已放行非 https 生产启动（REQUIRE_HTTPS_IN_PRODUCTION=off）：http 下会话 Cookie 不带 Secure，请勿对外提供服务。\n`);
  noteStartup('warn', '非 https 生产启动已放行（REQUIRE_HTTPS_IN_PRODUCTION=off）');
}
/* 心跳在全部启动闸通过后登记，避免被拒绝的进程留下"仍在线"的假象。 */
await startInstanceHeartbeat();
/* 日志里永远不出现口令：stdout 会被平台采集、也会落进 logs/，留存面比数据库宽得多 */
if (boot.admin.created) console.log(`[bootstrap] 已创建管理员 ${boot.admin.login_name}（初始口令来自 ADMIN_INIT_PASSWORD，首次登录必须更换；口令不回显）`);
if (boot.migrations?.length) console.log(`[bootstrap] 数据升级已执行：${boot.migrations.map(m => m.id).join('、')}`);
/* 兜底文件里的审计回灌进库：需求 §十一 承诺"落本地文件供回灌"，只写不读等于没做。
   必须在建表之后（表还没有就回灌会把启动带崩），且失败不挡启动——剩下的行留在文件里下次再试。 */
try {
  const { replayAuditFallback } = await import('./lib/audit.mjs');
  const rb = await replayAuditFallback();
  if (rb.replayed || rb.merged) console.log(`[audit] 兜底回灌：写回 ${rb.replayed} 条（合并上次残件 ${rb.merged} 个）${rb.left ? `，仍有 ${rb.left} 条留待下次` : ''}`);
} catch (e) { console.warn('[audit] 兜底回灌失败（不影响启动）：', e.message); }
console.log(`[version] build=${versionInfo().build}（前端每 10 分钟探一次，换版只提示不自动刷新）`);

if (config.seed) {
  const { seed } = await import('./db/seed.mjs');
  const r = await seed({ force: false });
  if (r.created) console.log('[seed] 已写入演示数据：', JSON.stringify(r.summary));
}

// PORT 未给时默认 8788（平台注入 PORT 也照用）。监听地址见 config.bindHost（生产只绑 127.0.0.1，对外由 Nginx 终结 https）
const server = app.listen(config.port, config.bindHost, async () => {
  /* 备份范围与口令有效期都必须在横幅上看得见：这两条是"出厂默认与验收口径不同"的开关，
     少看一行就是"以为备了材料其实没备""以为会强制改密其实不拦"。取不到计划（表还没建好）
     也不能把启动带崩，所以整段包在 try 里。 */
  let backupLine = '（备份计划读取失败，界面「运维 → 备份与恢复」里看）';
  let withMaterials = null;
  try {
    const p = await getPlan();
    withMaterials = p.include_materials;
    backupLine = `范围=${p.include_materials ? '数据库 + 全部材料' : '仅数据库（材料不进每日备份，靠服务器快照或单独同步）'}`
      + `，每日 ${p.at_time}，保留 ${p.keep} 份，仓=${p.capability?.backup_store || '—'}`;
  } catch { /* 用兜底文案 */ }
  console.log(`通用评审系统 已启动
  访问地址 : ${config.publicBaseUrl}${config.env === 'production' && !config.publicUrlIsHttps ? '（⚠ 非 https：会话 Cookie 不带 Secure，请勿对外）' : ''}
  监听     : ${config.bindHost}:${config.port}${config.bindHost === '127.0.0.1' ? '（仅本机，前面需有反向代理）' : ''}
  运行环境 : ${config.env}
  数据库   : ${config.db.driver}${config.db.driver === 'sqlite' ? ` (${config.db.file})` : ''}
  文件存储 : ${config.storage.driver}
  每日备份 : ${backupLine}
  服务器时区: UTC${-new Date().getTimezoneOffset() >= 0 ? '+' : '-'}${Math.abs(-new Date().getTimezoneOffset() / 60)} · 现在 ${nowStr()}（全系统的截止时间与定时都按这个钟点，跑 UTC 的机器会让截止整体偏 8 小时）
  强制改密 : ${config.auth.enforcePwdChange ? '开（未换初始口令的账号业务接口 403）' : '关（默认：可带初始口令一直评审，只提醒不拦；按二级等保验收时设 ENFORCE_PWD_CHANGE=on）'}
  反代信任 : ${config.trustProxy ? `开（TRUST_PROXY=${config.trustProxy}）` : '关（不采信 X-Forwarded-For，留痕取 socket 地址；有反代时设 TRUST_PROXY=loopback）'}
  管理员   : 见 ADMIN_INIT_PASSWORD（口令不写日志、不写代码）`);
  noteStartup('start', `${config.env} ${config.bindHost}:${config.port} base=${config.publicBaseUrl} backup=${withMaterials === null ? 'unknown' : withMaterials ? 'full' : 'data-only'}`);
});

/* 长驻与慢网络下的连接治理（数值全部来自配置，代码不写死）：
   keepAliveTimeout 要大于云托管网关的空闲回收时间，否则网关刚关、服务端还留着半开连接，
   表现为偶发 502/连接被重置；headersTimeout 必须再大于 keepAliveTimeout，
   否则慢客户端发完请求头就可能被判超时。
   requestTimeout 给材料流留出足够时间但不至于悬挂：翻阅时浏览器会频繁取消请求，
   没有上限时半开连接会一直占着句柄。 */
server.keepAliveTimeout = config.http.keepAliveTimeoutMs;
server.headersTimeout = config.http.headersTimeoutMs;
server.requestTimeout = Number(config.http.requestTimeoutMs) || 300000; // 请求体接收必须有上限；响应流不受此计时截断
server.maxHeadersCount = 200;

/* 备份定时器：进程内一分钟醒一次，到点且今天还没备过才动手（多实例靠 day_key 唯一约束只落一份）。
   先收拾上一次进程留下的"还在跑"的记录——进程都没了，那份永远不会有清单，留着只会让人以为有还原点。 */
const stale = await recoverStaleRuns();
if (stale.backups || stale.restores) console.log(`[backup] 收台上次未完成的记录：备份 ${stale.backups} 份、回退 ${stale.restores} 次`);
/* H-5：导入作业的卡死回收不能只等管理员打开作业清单（GET /jobs）才跑——
   进程重启后上次留下的 planning/running 作业会一直占着"该包已发起作业"的判重闸。
   开机先收一次，口径与清单页同源（超龄阈值一致）。 */
{
  const { reviveStalledJobs } = await import('./services/import-job.mjs');
  const rv = await reviveStalledJobs().catch(e => { console.warn('[import] 开机回收导入作业失败（不影响评审）：', e.message); return null; });
  if (rv && (rv.revived_jobs || rv.failed_planning_jobs)) {
    console.log(`[import] 收台上次未完成的导入作业：回到待续推 ${rv.revived_jobs} 个、中断计划标失败 ${rv.failed_planning_jobs} 个`);
  }
}
startBackupScheduler({
  onTick: r => {
    if (r?.ran) console.log(`[backup] 定时备份完成 ${String(r.id).slice(0, 8)}（${r.scope}，${(r.bytes / 1048576).toFixed(1)}MB，校验 ${r.verify}）`);
    else if (r?.error) console.warn('[backup] 定时备份失败：', r.error);
  },
});
{
  const p = await getPlan();
  console.log(`[backup] 备份仓 ${p.capability.backup_store}:${p.capability.backup_location} · 每日 ${p.at_time}${p.enabled ? '' : '（已停用）'} · 保留 ${p.keep} 份 · ${p.next_run_at ? `下一次 ${p.next_run_at}` : '不再自动触发'}`);
  /* 时刻写坏时不"猜一个"：`new Date(y,m,d,25,99)` 会顺延到另一天的另一个钟点，
     于是界面写着每日 25:00、实际在别的时间备份，而管理员以为凌晨已经备过了。 */
  if (p.enabled && !p.next_run_at) {
    console.warn(`[backup] 每日触发时刻「${p.at_time}」不是有效时间（应为 HH:mm，小时 0~23、分钟 0~59），定时备份不会执行；请在「备份与恢复」页改回，或修正 BACKUP_AT_TIME`);
  }
  if (!p.capability.auto_restore) console.warn(`[backup] ${p.capability_text}`);
}

/* 过期上传会话的回收心跳：以前只有"有人新建/查询会话"时才顺手回收，
   于是关掉浏览器的半成品会永远留在暂存区（COS 上的分块按量计费，界面上又看不见）。
   与备份定时器互不相干，各自 unref，不拖住进程退出。 */
let uploadGcTimer = null;
let uploadGcRunning = false;
async function runUploadGc() {
  /* 单飞：回收过程要扫暂存区、逐个 abort 分片，超过 60 秒时下一拍会叠上来；
     两轮同时跑会对同一批会话重复删除并互相打日志。 */
  if (uploadGcRunning) return;
  uploadGcRunning = true;
  try {
    const { gcExpiredUploads } = await import('./services/upload.mjs');
    const r = await gcExpiredUploads();
    if (r?.cleaned) console.log(`[upload] 回收过期上传会话 ${r.cleaned} 个（暂存分片一并中止）`);
  } catch (e) { console.warn('[upload] 过期会话回收失败（不影响评审）：', e.message); }
  finally { uploadGcRunning = false; }
}
uploadGcTimer = setInterval(runUploadGc, Math.max(60000, config.upload.gcEveryMinutes * 60000));
uploadGcTimer.unref?.();
setTimeout(runUploadGc, 5000).unref?.();     // 开机后先收一次：上一次进程留下的半成品此刻已经算过期了

/**
 * 定时提醒心跳（每分钟）。提醒是"评审现场"的事，晚几分钟发不要紧，
 * 但绝不能因为进程重启就漏掉——计划行的 sent_at 是幂等锁，
 * 错过时点的那一条会在下一次心跳补发一次（且仅一次）。
 * 与备份定时器一样：失败只出声不影响评审，进程被回收也不留下"记了却没发出去"的账。
 */
let reminderRunning = false;
async function runReminderTick() {
  /* 与上传回收同一条口径：一轮没跑完（邮件/站内信慢）时，下一分钟不再叠一轮，
     避免同一计划被两轮同时读到未发送状态而重复发提醒。 */
  if (reminderRunning) return;
  reminderRunning = true;
  try {
    const { tickReminderPlans } = await import('./services/reminder-plan.mjs');
    const r = await tickReminderPlans({});
    if (r?.sent) console.log(`[reminder] 到点提醒 ${r.sent} 条：${(r.plans || []).map(p => `${p.at_time}→${p.sent_to}人`).join('，')}`);
  } catch (e) { console.warn('[reminder] 定时提醒心跳失败（不影响评审）：', e.message); }
  finally { reminderRunning = false; }
}
const reminderTimer = setInterval(runReminderTick, 60000);
reminderTimer.unref?.();
setTimeout(runReminderTick, 8000).unref?.();  // 开机先跑一次：停机期间到点的提醒在这里补上

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] 收到 ${signal}，先停止接收新请求，再排空在途写入与后台任务`);
  const closed = new Promise(resolve => server.close(resolve));
  stopBackupScheduler();
  if (uploadGcTimer) clearInterval(uploadGcTimer);
  if (reminderTimer) clearInterval(reminderTimer);
  const deadline = Date.now() + 30000;
  const bounded = async (name, work) => {
    const left = Math.max(1, deadline - Date.now());
    let timer;
    try {
      return await Promise.race([work(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name}排空超时`)), left); })]);
    } catch (e) { console.warn(`[shutdown] ${e.message}`); return null; }
    finally { clearTimeout(timer); }
  };
  await bounded('备份/恢复', async () => {
    const { waitForBackupScheduler } = await import('./services/backup-scheduler.mjs');
    const { waitForBackupIdle } = await import('./services/backup.mjs');
    await waitForBackupScheduler();
    await waitForBackupIdle();
  });
  await bounded('在途HTTP请求', () => closed);
  try {
    const { flushAudit } = await import('./lib/audit.mjs');
    await flushAudit();
  } catch (e) { console.warn('[shutdown] 审计排空失败:', e.message); }
  try {
    const { flushErrorLog } = await import('./lib/metrics.mjs');
    await flushErrorLog();
  } catch (e) { console.warn('[shutdown] 错误日志排空失败:', e.message); }
  /* 数据库队列必须先排空；心跳最后撤，且只有排空成功才撤。
     若排空超时，保留心跳到 30 秒超龄，宁可让其他实例多等一会儿，也不能在旧写队列仍活着时允许换库。 */
  const drained = await bounded('数据库排空', () => drainDb());
  if (drained) await bounded('实例心跳', () => stopInstanceHeartbeat());
  else console.warn('[shutdown] 数据库未确认排空，保留实例心跳至超龄，禁止其他实例立即恢复');
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
