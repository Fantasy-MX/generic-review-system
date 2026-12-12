import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import config from './config.mjs';
import { db, initDb, dbStats, schemaWarnings } from './db/index.mjs';
import { h } from './lib/http.mjs';
import { newId, nowStr } from './lib/util.mjs';
import { currentAccount, requireRole } from './lib/auth.mjs';
import { metricsMiddleware, runtimeStats, recordError } from './lib/metrics.mjs';
import { diskUsage, lowWatermark } from './lib/disk.mjs';
import { stats as authzStats } from './lib/authz-cache.mjs';
import { serverSrcOf } from './lib/version.mjs';
import { staticGzip, jsonGzip } from './lib/gzip.mjs';
import { auditStats } from './lib/audit.mjs';
/* 静态导入而不是 await import()：动态导入在 `test:lint` 的"未导入即调用"体检里是隐形的，
   上一版这里用 Promise.all([import(...)]) 取 healthSnapshot，同时 dbProbe 里用了没导入的 db——
   健康检查会直接 ReferenceError，而这条链子当场把它拦下来了。 */
import { healthSnapshot } from './services/backup.mjs';
import { schedulerStatus } from './services/backup-scheduler.mjs';
import { maintenanceGate, maintenanceStatus } from './lib/maintenance.mjs';
import { runtimeIdentity } from './lib/runtime-identity.mjs';

/** 健康检查里的备份块：任何一步取不到都不能把健康检查带崩，所以整块兜住返回 null */
async function backupHealth() {
  try { return await healthSnapshot(schedulerStatus()); } catch { return null; }
}

/** 健康检查里的磁盘块：备份仓、材料仓、库文件所在分区各看一眼，读不到显式标记 unknown。 */
async function diskHealth() {
  const targets = [...new Set([config.backup.dir, config.storage.dir, path.dirname(config.db.file)])];
  const volumes = [];
  for (const t of targets) {
    const d = await diskUsage(t);
    if (!d) {
      volumes.push({ path: t, unknown: true, warning: '无法读取该路径所在分区的容量与可用空间' });
      continue;
    }
    const low = lowWatermark(d, config.backup.minFreeGb);
    volumes.push({ ...d, low_free_gb: low?.free_gb ?? null, warning: low?.message || '' });
  }
  if (!volumes.length) return null;
  const known = volumes.filter(v => !v.unknown && Number.isFinite(Number(v.used_pct)));
  return {
    volumes,
    unknown_count: volumes.filter(v => v.unknown).length,
    max_used_pct: known.length ? Math.max(...known.map(v => Number(v.used_pct) || 0)) : null,
    warning: volumes.find(v => v.warning)?.warning || '',
  };
}

/**
 * 真的去问一次库。
 * 只看"进程还在"的健康检查是不够的：SQLite 的语句队列一旦排在长事务后面，界面会全体转圈
 * 而进程毫无异常。所以这里带一个短超时，问不出来就把 ok 降成 false，
 * 并把耗时报出去——值班据此能分清"服务活着"和"服务活着但答不上话"。
 */
async function dbProbe() {
  const started = Date.now();
  let timer = null;
  try {
    const row = await Promise.race([
      db.get('SELECT 1 AS ok_'),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('查询超时')), 2000); }),
    ]);
    return { ok: Number(row?.ok_ ?? row?.OK ?? 1) === 1, ms: Date.now() - started };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: String(e.message || e).slice(0, 80) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 就绪检查与探活分开：库能答话不代表还存在可用的超级管理员。查询失败按 0 处理，明确 not ready。 */
async function activeAdminProbe() {
  let timer = null;
  try {
    const row = await Promise.race([
      db.get("SELECT COUNT(*) AS c FROM account WHERE role = 'admin' AND status = 'active'"),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('管理员就绪查询超时')), 2000); }),
    ]);
    const count = Number(row?.c || 0);
    return { active_admin: count > 0, active_admin_count: count };
  } catch {
    return { active_admin: false, active_admin_count: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createApp() {
  await initDb();
  const app = express();
  app.disable('x-powered-by');
  /* 反代信任改成配置项（`TRUST_PROXY`，默认关）。原先这里写死 `true`，
     等于相信任何来路的 `X-Forwarded-For`——留痕里的来源地址就能由请求方自己填，
     登录锁定也会算到别人头上。单机形态是自己机器上的 Nginx，配 `loopback` 就够；
     备用云上形态由平台网关终结，才配 `true` 或跳数。见 config.mjs 的同名条目。 */
  app.set('trust proxy', config.trustProxy);
  /* 在途计数与过载保护排在 body parser **之前**：它只看 req.path，不需要请求体。
     原先排在 express.json 后面，过载时新请求要先把最多 8MB 的请求体读完才拿到 503，
     而 §5.7 要的是"立刻拒绝一部分、保住已受理的请求"——读体那几秒两个目标都在被牺牲。 */
  app.use(metricsMiddleware);
  app.use(maintenanceGate); // 恢复换库期间先于请求体解析拒绝新请求，并排空已在途请求
  /* 登录走 auth.routes 自己的 16KB JSON parser；全局 parser 必须让路，否则会先按 8MB 收体，
     独立上限就形同虚设。大小写与末尾斜杠也覆盖，避免换写法绕过（Express 默认路由同样接受它们）。 */
  const isLoginRequest = req => req.method === 'POST' && /^\/api\/auth\/login\/?$/i.test(req.path);
  const parseJson = express.json({ limit: '8mb' });
  const parseForm = express.urlencoded({ extended: false, limit: '2mb' });
  app.use((req, res, next) => isLoginRequest(req) ? next() : parseJson(req, res, next));
  app.use((req, res, next) => isLoginRequest(req) ? next() : parseForm(req, res, next));
  app.use(jsonGzip());          // 只压 res.json 的响应体；材料流与 xlsx/zip 导出不受影响
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      /* frame-ancestors 'self'：不挡住工作台内嵌自己的预览 iframe，但挡住任何第三方站点
         把评审界面套壳——套壳之后"点开就是待办、按一下就是提交"这类诱导才有着力点。
         材料流响应另外单独带 X-Frame-Options，见 modules/material.routes.mjs。 */
      "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self' blob:; connect-src 'self'; frame-ancestors 'self'");
    /* HSTS 只在"生产且对外地址确实是 https"时下发：本机 http 下这条头不但无效，
       还会把浏览器对 localhost 的 http 记忆锁死，反而让人以为系统坏了。
       180 天、不带 includeSubDomains——学校子域名下可能还挂着别的站点，不该由这个系统替它们决定。 */
    if (config.env === 'production' && /^https:\/\//i.test(config.publicBaseUrl)) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    }
    /* 只有显式信任反代才读转发头，并取链末最靠近本机的一跳；首段可由客户端伪造。
       登录限速与审计都复用这个值，不能直接使用 trust proxy=true 时 Express 可能返回的首段。 */
    const xff = config.trustProxy
      ? String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean) : [];
    req.clientIp = xff.length ? xff[xff.length - 1] : String(req.socket.remoteAddress || '');
    next();
  });

  /* 探活与就绪分开：进程调度器只看 live；负载均衡/发布检查看 readiness。
     维护、数据库探针失败或没有可用管理员时 readiness 返回 503，不能再用 HTTP 200 假装可交付。 */
  app.get('/api/health/live', h((req, res) => res.json({ ok: true, time: new Date().toISOString() })));
  app.get('/api/health', h(async (req, res) => {
    const [probe, admin] = await Promise.all([dbProbe(), activeAdminProbe()]);
    const maintenance = maintenanceStatus();
    /* 公开面只留"探活 + 数值型运维指标"：recent_errors 里的账号名/原始错误文本、磁盘绝对路径、
       schema 复核明细属于内部信息，免登录不该给（2026-11-07 五视角审阅·安全）。
       编号 trace/方法/路径/状态保留——界面承诺的"报编号可反查"与外部监控都不依赖敏感字段；
       带账号与原文的完整版在 /api/health/detail（管理员）。 */
    const rt = runtimeStats(dbStats) || {};
    /* last_unhandled 可能包含数据库/存储内部路径，公开面只保留计数，原文仅管理员详情可见。 */
    const publicMetrics = { ...rt };
    delete publicMetrics.last_unhandled;
    const publicRt = { ...publicMetrics, recent_errors: (rt.recent_errors || []).map(e => ({ at: e.at, trace: e.trace, method: e.method, path: e.path, status: e.status })) };
    const diskFull = await diskHealth();
    const publicDisk = diskFull ? { ...diskFull, volumes: (diskFull.volumes || []).map(v => ({ total_bytes: v.total_bytes, free_bytes: v.free_bytes, used_pct: v.used_pct, low_free_gb: v.low_free_gb, warning: v.warning, unknown: !!v.unknown })) } : null;
    const ready = probe.ok && admin.active_admin && !maintenance.active && !maintenance.external_lock;
    if (!ready) res.setHeader('Retry-After', '5');
    return res.status(ready ? 200 : 503).json({
      /* ok 现在代表"库答得上话来"，不只是"进程还在"：SQLite 的语句排在长事务后面时，
         进程毫无异常而界面全体转圈——那种时候报 ok:true 的监控等于骗人。 */
      ok: probe.ok, ready, time: new Date().toISOString(),
      /* 本地回归需要源码指纹与驱动信息发现“旧实例/错副本”；生产公开面只保留就绪结论与数值指标。 */
      ...(config.env === 'local' ? { env: config.env, db: config.db.driver, storage: config.storage.driver, server_src: serverSrcOf(),
        identity: runtimeIdentity({ instanceId: config.instanceId, dbFile: config.db.file, storageDir: config.storage.dir }) } : {}),
      db_probe: probe.ok ? probe : { ...probe, error: '数据库暂不可用' }, // 公开面不回显驱动/主机/账号等原始错误
      runtime: publicRt,                              // 在途/分位延迟/RSS/事件循环延迟/连接池，运维与压测都看这里
      authz: authzStats(),
      audit: auditStats(),
      maintenance: maintenanceStatus(),
      /* 备份：值班最先要问的是"最近一次成功备份在什么时候、定时还在不在跑"，
         这件事过去只有登录管理员界面才看得到。取不到（表还没建、正在换库）也不能把健康检查带崩，
         所以整块包在 try 里，失败就回 null——健康检查本身必须永远能答"我还活着"。 */
      backup: await backupHealth(),
      /* 磁盘水位（自查表 R9 里"只能由外部脚本取 df -h"的那第三条指标，现在系统自己报）。
         读不到就回 null，不臆造数字；外部监控按 used_pct > 80 与 disk_warning 存在两条告警即可。 */
      disk: publicDisk,
      /* 时区与服务器时刻：全系统的"现在"取的是服务器本地时间（lib/util.mjs 的 nowStr），
         截止时间、定时提醒、备份到点全押在它上面。机器跑 UTC 时这些会整体偏 8 小时，
         而界面上一切正常——所以把时区偏移直接回显出来，让校时这件事能在验收时被看见。 */
      clock: { server_time: nowStr(), utc_time: new Date().toISOString(), tz_offset_minutes: -new Date().getTimezoneOffset() },
    });
  }));

  // 请求者身份（不拦截，供各模块按需判断）
  app.use(async (req, res, next) => {
    try { req.account = await currentAccount(req); } catch { req.account = null; }
    next();
  });

  /* 健康检查的"内部完整版"：带账号名/原始错误文本的 recent_errors、磁盘绝对路径、schema 复核明细。
     公开 /api/health 只给数值型指标与 trace 编号；要排障看原文，管理员登录后取这里（2026-11-07 安全审阅）。 */
  app.get('/api/health/detail', requireRole('admin'), h(async (req, res) => {
    const rt = runtimeStats(dbStats) || {};
    return res.json({
      env: config.env, db: config.db.driver, storage: config.storage.driver, server_src: serverSrcOf(),
      identity: runtimeIdentity({ instanceId: config.instanceId, dbFile: config.db.file, storageDir: config.storage.dir }),
      admin_readiness: await activeAdminProbe(),
      db_probe: await dbProbe(),                     // 管理员排障版才保留原始错误
      runtime: rt,                                    // 后台逃逸异常样本与完整错误原文仅管理员可见
      recent_errors: rt.recent_errors || [],
      recent_slow: rt.recent_slow || [],
      disk: await diskHealth(),
      schema_warnings: schemaWarnings(),
      authz: authzStats(),
      audit: auditStats(),
    });
  }));

  app.use('/api/auth', (await import('./modules/auth.routes.mjs')).default);
  app.use('/api/admins', (await import('./modules/admin.routes.mjs')).default);
  app.use('/api/batches', (await import('./modules/batch.routes.mjs')).default);
  app.use('/api/review-types', (await import('./modules/review-type.routes.mjs')).default);
  app.use('/api/workflow', (await import('./modules/workflow.routes.mjs')).default);
  /* 复数别名仅兼容旧客户端；新代码统一使用单数，响应头标明弃用，便于后续迁移。 */
  app.use('/api/workflows', (req, res, next) => { res.setHeader('Deprecation', 'true'); next(); },
    (await import('./modules/workflow.routes.mjs')).default);
  app.use('/api/experts', (await import('./modules/expert.routes.mjs')).default);
  app.use('/api/projects', (await import('./modules/project.routes.mjs')).default);
  app.use('/api/uploads', (await import('./modules/upload.routes.mjs')).default);
  app.use('/api/import', (await import('./modules/import-job.routes.mjs')).default);
  app.use('/api/groups', (await import('./modules/group.routes.mjs')).default);
  app.use('/api/assign', (await import('./modules/assign.routes.mjs')).default);
  app.use('/api/materials', (await import('./modules/material.routes.mjs')).default);
  app.use('/api/review', (await import('./modules/review.routes.mjs')).default);
  app.use('/api/summary', (await import('./modules/summary.routes.mjs')).default);
  app.use('/api/export', (await import('./modules/export.routes.mjs')).default);
  app.use('/api/dashboard', (await import('./modules/dashboard.routes.mjs')).default);
  app.use('/api/audit', (await import('./modules/audit.routes.mjs')).default);
  app.use('/api/meta', (await import('./modules/meta.routes.mjs')).default);
  app.use('/api/backups', (await import('./modules/backup.routes.mjs')).default);

  // 静态前端（零构建，同名替换即发布；由本机 Nginx 直接托管，见 deploy/装机步骤.md）
  const web = path.join(config.root, 'web');
  /**
   * 入口页与代码/样式一律"每次回源校验"，图片等非代码资源才按 maxAge 缓存。
   * 这条规则就是"一边评审一边改"能成立的前提：本项目文件名不带哈希，发布就是同名替换，
   * HTML 若被缓存一小时，管理员刷新页面还是旧壳，新旧两套模块会在同一个会话里混着跑，
   * 出的是解释不清的错；js/css 同理（gzip 命中时由 lib/gzip.mjs 下发同样的头，这里兜住不带 gzip 的请求）。
   * 有 ETag 时回源只花一个 304，代价可以忽略。
   */
  const REVALIDATE = 'public, max-age=0, must-revalidate';
  const TEXT_ASSET = /\.(?:html|js|mjs|css|svg|json)$/i;
  app.use(staticGzip(web));     // 文本资源走预压 + ETag 回源校验；未命中或非文本仍由下面的 static 处理
  app.use(express.static(web, {
    index: 'index.html', extensions: ['html'], maxAge: config.env === 'local' ? 0 : '1h',
    setHeaders: (res, filePath) => {
      if (TEXT_ASSET.test(filePath)) res.setHeader('Cache-Control', REVALIDATE);
      /* 预览页的票据在 URL 里：这个文档再发出去的子请求（css/js）会把完整地址带成 Referer。
         全局那条是 same-origin，挡不住同源；而 `<meta name="referrer">` 会被 HTTP 头压制
         （规范上头优先于 meta），所以只能在这里按文件下发，光写 meta 是不生效的。 */
      if (/[\\/]preview\.html$/i.test(filePath)) res.setHeader('Referrer-Policy', 'no-referrer');
    },
  }));
  app.get('/favicon.ico', (req, res) => { res.status(204).end(); });

  // 前端 hash 路由，仅需兜底 index.html
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'NOT_FOUND', message: `未知接口：${req.path}` });
    const indexHtml = path.join(web, 'index.html');
    if (fs.existsSync(indexHtml)) { res.setHeader('Cache-Control', REVALIDATE); return res.sendFile(indexHtml); }
    return res.status(500).send('web/index.html 缺失');
  });

  // 统一错误出口
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    /* 与 h() 同一道闸：响应已开始传输后发生的流错误不能再写 JSON。
       Express 的默认错误处理会因此再次抛 ERR_HTTP_HEADERS_SENT。 */
    if (res.headersSent || res.writableEnded) { res.destroy?.(); return; }
    /* 走到这里的都是"没被 h() 包住"的错误：请求体解析失败、体过大、分块流断裂等。
       这些必须给中文可读原因，绝不能把 body-parser 的英文原文（"Unexpected token ..."）
       或 Node 内部错误直接甩给管理员——他们看不懂，也不知道该重做什么。 */
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'BAD_JSON', message: '请求内容格式不正确（不是有效的 JSON 或表单），请刷新页面后重试' });
    }
    if (err?.type === 'entity.too.large') {
      if (/^\/api\/auth\/login\/?$/i.test(req.path)) {
        return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE',
          message: `登录请求内容过大（上限 ${Math.ceil(config.auth.loginBodyMaxBytes / 1024)}KB），请精简后重试` });
      }
      return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: '本次提交内容过大（上限 8MB）。材料包请改用「② 导入材料」的分片上传通道，或分批提交' });
    }
    if (err?.code === 'LIMIT_FILE_SIZE') {
      /* 提示里报的数字必须是**真的把这次请求挡下的那个上限**：multer 的 err.limit 就是它。
         以前这里一律引用材料单次上限，于是一份 25MB 的汇总表被 20MB 的表上限挡下时，
         管理员看到的是"超过 50MB 请走大文件通道"——照着做只会更糊涂。
         现在三条入口各有一个上限（表格 / 包类一次请求 / 单个文件），建议必须按"到底哪条挡的"给：
         单文件那条根本没有"另一条通道"可走（分片通道只为压缩包而存在），
         对它说"请走大文件通道"是死路一条。 */
      const mb = n => (Number(n) / 1048576).toFixed(0);
      const gb = n => (Number(n) / 1073741824).toFixed(0);
      const fired = Number(err?.limit) > 0 ? Number(err.limit) : config.storage.maxBytes;
      const oneFile = config.storage.maxBytes;                        // 单份材料 / 预览伴生文件
      const pkg = config.upload.packageDirectMaxBytes;                // 压缩包一次请求
      const xlsx = config.upload.xlsxMaxBytes;                        // 两张批量导入表
      let hint = '';
      if (fired === oneFile) hint = `（单个文件上限 ${mb(oneFile)}MB：这一份请先压缩或拆分页面；要把多项评审对象的材料一次传上来，请用「② 导入材料」，它按分片续传）`;
      else if (fired === pkg) hint = `（超过 ${mb(pkg)}MB 的压缩包请走「② 导入材料」大文件通道：分片续传、可导入到 ${gb(config.upload.packageMaxBytes)}GB）`;
      else if (fired === xlsx) hint = `（汇总表与建组·评委·派发表按这张表的上限 ${mb(xlsx)}MB；表格过大请先精简行）`;
      return res.status(413).json({
        error: 'FILE_TOO_LARGE',
        message: `上传文件超过本次入口的上限 ${mb(fired)}MB，请拆分后重试${hint}`,
      });
    }
    if (err?.code === 'ECONNRESET' || err?.code === 'EREQUESTABORT' || err?.name === 'AbortError') {
      res.socket?.destroy();          // 客户端已断开，没什么可回的
      return;
    }
    const status = err.status || err.statusCode || 500;
    if (status >= 500) {
      const trace = newId().slice(0, 8);
      const reqPath = String(req.originalUrl || req.url || req.path || '').split('?')[0];
      console.error(`[500 ${trace}] ${req.method} ${reqPath}`, err);
      /* 这条路走的是"路由外面"的错（请求体解析、静态资源、超时），与 lib/errors.mjs 同一口径：
         编号必须能在 logs/errors.log 与 /api/health 的 recent_errors 里查到，
         否则界面承诺"把这个编号告诉维护人员"就是空的——只活在没被重定向的 stdout 里。
         path 同样去掉 query，避免预览票据 ?t= 落日志。 */
      recordError({ trace, method: req.method, path: reqPath, status: 500,
        accountId: req.account?.id, accountName: req.account?.name, message: String(err?.message || err || '') });
      return res.status(500).json({ error: 'INTERNAL', message: `系统处理出错（编号 ${trace}），本次操作未完成，请稍后重试或把这个编号告诉维护人员` });
    }
    res.status(status).json({ error: err.code || 'REQUEST_FAILED', message: err.message || '请求失败' });
  });

  return app;
}
