import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 极简 .env 读取（零依赖，本机与生产机的环境变量都可覆盖；进程环境变量优先） */
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}

const ROOT = path.resolve(import.meta.dirname, '..');
loadEnv(path.join(ROOT, '.env'));

const num = (v, d) => (v === undefined || v === '' || isNaN(+v) ? d : +v);
const bool = (v, d) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(String(v)));
/**
 * 三态布尔开关：**只有显式给了值才覆盖默认**，空值一律回到默认。
 * 为什么不能直接用上面的 bool()：`.env.example` 与云托管控制台里留一行空值
 * （`BACKUP_ENABLED=`、`LOGIN_CAPTCHA=`——照抄模板没填、或想"稍后再配"）是极常见的操作，
 * 而空串在 bool() 眼里等于"假"。对那些**默认应当为真**的开关，这一下就把功能静默关了：
 * 每日备份不再跑、登录不再要验证码，界面上却看不出任何异常。
 * 这类"配置没写对但系统假装一切正常"正是本系统一直按最坏情况防的那一类，
 * 所以默认为真的开关一律走这里，不给空值留解释空间。
 */
const boolEnv = (name, dft) => {
  const raw = String(process.env[name] ?? '').trim();
  return raw ? bool(raw) : dft;
};
/**
 * 安全关键数值只在这里严格解析：空值仍沿用默认，非十进制数、NaN/Infinity、非整数或越界
 * 一律在启动时报错，不再静默回退或把限制改成 0。普通业务/性能配置继续使用上面的 num()。
 * 已经文档化的下限钳制仍保留（例如会话 TTL 填 1 小时会抬到 2 小时），不改变合法配置。
 */
const strictNum = (name, dft, { integer = false, min = -Infinity, max = Infinity } = {}) => {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return dft;
  const text = String(raw).trim();
  const n = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) ? Number(text) : NaN;
  const kind = integer ? '整数' : '有限数值';
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) {
    throw new Error(`[config] ${name} 必须是${kind}${Number.isFinite(min) ? `（不小于 ${min}）` : ''}`
      + `${Number.isFinite(max) ? `（不大于 ${max}）` : ''}，当前值「${text}」不合法`);
  }
  return n;
};
const strictAtTime = (name, dft) => {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return dft;
  const text = String(raw).trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    throw new Error(`[config] ${name} 必须是有效的 HH:mm 时间（00:00~23:59），当前值「${text}」不合法`);
  }
  return text;
};
/**
 * 运行环境只在这里判定一次：**只有显式 NODE_ENV=local 才是本机环境**，其余一律 production。
 * 漏配不能再启用开发密钥、关闭验证码或改变 Cookie 安全口径。显式 local 仍不得携带部署旁证；
 * 确需带部署配置做本机回归时，ALLOW_LOCAL_IN_PROD=1 只放行冲突检查，实际仍强制 production。
 */
const rawEnv = (process.env.NODE_ENV || '').trim();
const publicUrl = (process.env.PUBLIC_BASE_URL || '').trim();
const deploySignals = [];
if (publicUrl && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(publicUrl)) deploySignals.push(`PUBLIC_BASE_URL=${publicUrl}`);
if ((process.env.STORAGE_DRIVER || '').trim().toLowerCase() === 'cloudbase') deploySignals.push('STORAGE_DRIVER=cloudbase');
if (process.env.TENCENTCLOUD_RUNENV || process.env.K_SERVICE) deploySignals.push('云托管注入的运行环境变量');
const allowLocalInProd = /^(1|true|yes|on)$/i.test((process.env.ALLOW_LOCAL_IN_PROD || '').trim());
if (rawEnv === 'local' && deploySignals.length && !allowLocalInProd) {
  throw new Error(`[config] NODE_ENV=local 与部署旁证（${deploySignals.join('、')}）冲突：`
    + '本机调试不应带部署配置启动。请移除部署旁证或改为 production；'
    + '确需临时放行须显式设置 ALLOW_LOCAL_IN_PROD=1（仍按 production 安全口径运行，不启用开发密钥）');
}
const ENV = rawEnv === 'local' && !(deploySignals.length && allowLocalInProd) ? 'local' : 'production';
if (rawEnv === 'local' && deploySignals.length) {
  console.warn('[config] ALLOW_LOCAL_IN_PROD=1：NODE_ENV=local 命中部署旁证，已强制按 production 安全口径运行（不启用开发密钥）');
}
const DEV_SECRET = 'local-dev-secret-change-me';
const AUTH_SECRET = process.env.AUTH_SECRET || (ENV === 'local' ? DEV_SECRET : '');

/* Node.js 官方修复线与 package.json engines 同口径；生产遇到未修复版本必须升级，local 仅警告放行做测试。 */
const SUPPORTED_NODE_RANGES = '>=24.22.3 <26 || >=26.13.1 || >=22.23.5 <23';
const nodeVersion = process.versions.node;
const nodeParts = /^(\d+)\.(\d+)\.(\d+)/.exec(nodeVersion || '');
const nodeMajor = Number(nodeParts?.[1]);
const nodeMinor = Number(nodeParts?.[2]);
const nodePatch = Number(nodeParts?.[3]);
const nodeAtLeast = (major, minor, patch) => nodeMajor > major
  || (nodeMajor === major && (nodeMinor > minor || (nodeMinor === minor && nodePatch >= patch)));
const nodeSupported = !!nodeParts && ((nodeMajor === 22 && nodeAtLeast(22, 23, 5))
  || (nodeMajor === 24 && nodeAtLeast(24, 22, 3))
  || (nodeMajor === 26 && nodeAtLeast(26, 13, 1))
  || nodeMajor > 26);
if (!nodeSupported) {
  const message = `当前 Node.js ${nodeVersion || '未知'} 不在官方修复线（${SUPPORTED_NODE_RANGES}），请升级到受支持版本`;
  const testOverride = ENV === 'production' && /^(1|true|yes|on)$/i.test(String(process.env.ALLOW_UNSAFE_NODE || '').trim());
  if (ENV === 'production' && !testOverride) throw new Error(`[config] ${message}；生产环境拒绝启动`);
  console.warn(`[config] ${message}；${testOverride ? '测试显式放行，严禁用于生产' : '仅允许 local 测试继续，不用于生产'}`);
}

/**
 * 本进程的身份。云托管是多实例，"谁在跑这份备份"必须能问出来——
 * 否则 B 实例发布/重启时的开机收台会把 A 实例**正在写**的备份当孤儿删掉。
 * 部署时把它注入成实例名（`BACKUP_INSTANCE_ID={{ instanceName }}`）最清楚，
 * 没给就用 主机名+进程号+随机尾，够区分同一台机上的多个进程。
 */
const INSTANCE_ID = process.env.INSTANCE_ID
  || process.env.BACKUP_INSTANCE_ID
  || `${os.hostname?.() || 'host'}:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;
const port = strictNum('PORT', 8788, { integer: true, min: 0, max: 65535 });

export const config = {
  root: ROOT,
  env: ENV,
  instanceId: INSTANCE_ID,
  port,
  /**
   * 监听地址：local 默认只绑 127.0.0.1，production 默认 0.0.0.0 并可由 BIND_HOST 调整。
   * 单机生产形态（Nginx 反代 + 只开 443）应显式设 127.0.0.1，避免应用端口直接对外。
   */
  bindHost: (process.env.BIND_HOST || '').trim() || (ENV === 'local' ? '127.0.0.1' : '0.0.0.0'),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || `http://localhost:${port}`,
  /**
   * 对外地址是不是 https。**这道值有两个用处**：① `setSession` 的 `Secure` 按它判定（不跟环境名走，
   * 见 `lib/auth.mjs`），所以"http 生产"不会出现"Cookie 存不住、点了没反应"那种坏法；
   * ② 生产形态下它是 https 吗——不是就要问一道闸（`REQUIRE_HTTPS_IN_PRODUCTION`，见 `server/index.mjs`
   * 的启动自检），因为 http 上口令与会话都是明文，等保要的传输保密性落不了地。
   * 只有内网用 IP 临时验收这种明确场景才允许设 `REQUIRE_HTTPS_IN_PRODUCTION=off` 放行，
   * 放行时启动横幅会给一条醒目的告警，不把"能起来"当成"配好了"。
   */
  requireHttpsInProduction: boolEnv('REQUIRE_HTTPS_IN_PRODUCTION', true),
  publicUrlIsHttps: /^https:\/\//i.test(publicUrl),
  /**
   * 反代信任。**默认关**：原先写死 `app.set('trust proxy', true)` 等于信任任何来路的
   * `X-Forwarded-For`，任何人都能靠自填请求头伪造留痕里的来源地址（登录锁定也会跟着算错人）。
   * 单机形态前面是自己的 Nginx，设 `loopback`（只信本机来的那一跳）就够；
   * 备用云上形态由平台网关终结，设 `true` 或跳数。
   */
  trustProxy: (process.env.TRUST_PROXY || '').trim() === '' ? false
    : (/^(true|1|yes|on)$/i.test(process.env.TRUST_PROXY.trim()) ? true
      : (/^(false|0|no|off)$/i.test(process.env.TRUST_PROXY.trim()) ? false
        : process.env.TRUST_PROXY.trim())),   // 其余原样交给 Express（支持 'loopback'、'10.0.0.0/8'、跳数）

  db: {
    driver: 'sqlite',
    file: process.env.DB_FILE || path.join(ROOT, 'data', 'review.db'),
    /**
     * SQLite 的锁等待与重试（2026-10-20 补）。
     *
     * 同一进程内的写本来就被 FIFO 队列串成一条线，撞不上自己；这两项兜的是"库外还有别人"：
     * ① 运维用 sqlite3 命令行查/改数据，或误把第二个实例指到同一份库；
     * ② 备份/回退期间短暂换文件的那些瞬间。
     *
     * 为什么 `busyTimeoutMs` 默认只有 2 秒而不是常见的 8 秒：SQLite 是同步 API，
     * 撞锁时**整个事件循环**会跟着停——等 8 秒等于全站 8 秒不能响应任何请求，
     * 比让这一次写失败更糟。所以策略是"短等待 + 有限次重试"：单次最多等 2 秒，
     * 失败后按 60/120/240ms（带抖动）重做整个写操作，最多再试 3 次；
     * 只对 SQLITE_BUSY / SQLITE_LOCKED 重试，其他错误一次也不重试。
     */
    sqlite: {
      busyTimeoutMs: Math.max(0, num(process.env.DB_BUSY_TIMEOUT_MS, 2000)),
      busyRetries: Math.max(0, num(process.env.DB_BUSY_RETRIES, 3)),
      retryBaseMs: Math.max(1, num(process.env.DB_BUSY_RETRY_BASE_MS, 60)),
    },
  },

  /* 运行时与过载保护。全部数值可配，代码里不写死。 */
  http: {
    /* 单请求在途上限：超过即快速返回 503 + Retry-After，
       让 1c1g 这类小实例"拒绝部分请求"而不是把所有请求一起拖死。 */
    maxInFlight: Math.max(20, strictNum('HTTP_MAX_IN_FLIGHT', 160, { integer: true, min: 0 })),
    /* 给"提交/撤回/草稿"这类短写请求留的保底名额：材料 Range 流、导出、上传、备份
       同属长请求，先把它们挡在 maxInFlight - reserve 之外，避免 20 位专家集中翻大 PDF 时
       把最后几个名额占满、让关键写请求直接 503。0 = 关闭保留（退回原全局口径）。 */
    criticalReserve: Math.max(0, strictNum('HTTP_CRITICAL_RESERVE', 24, { integer: true, min: 0 })),
    keepAliveTimeoutMs: strictNum('HTTP_KEEP_ALIVE_MS', 65000, { integer: true, min: 0 }),
    headersTimeoutMs: strictNum('HTTP_HEADERS_TIMEOUT_MS', 75000, { integer: true, min: 0 }),
    /* 请求体接收总时限：防止未认证慢体长期占满在途名额；流式响应不受它截断 */
    requestTimeoutMs: Math.max(1000, strictNum('HTTP_REQUEST_TIMEOUT_MS', 300000, { integer: true, min: 0 })),
    /* 材料流式响应的块大小：一次只搬运这么多字节，内存与文件大小无关 */
    streamChunkBytes: Math.max(16 * 1024, num(process.env.STREAM_CHUNK_BYTES, 256 * 1024)),
    /* 单次 Range 允许的最大区间（防止被当作下载器整份搬运） */
    rangeMaxBytes: Math.max(1024 * 1024, num(process.env.RANGE_MAX_BYTES, 16 * 1024 * 1024)),
    /* 慢请求阈值（毫秒），进 /api/health 与告警日志 */
    slowMs: num(process.env.SLOW_REQUEST_MS, 2000),
    /* 静态文本资源 gzip：仅对 html/css/js/json/svg 生效，PDF 与 zip 不压 */
    compressStatic: boolEnv('COMPRESS_STATIC', true),
  },

  /* 身份查询短时缓存：专家长驻浏览时减少重复查库。
     TTL 很短，且账号启停/改密当场失效，不放宽权限判定。 */
  authCache: {
    ttlMs: strictNum('AUTH_CACHE_TTL_MS', 4000, { integer: true, min: 0 }),
    max: strictNum('AUTH_CACHE_MAX', 512, { integer: true, min: 0 }),
  },

  /* 审计写入异步批量落库：留痕仍不可丢（队列 + 退出前排空 + 写库失败落兜底文件）。 */
  audit: {
    batchSize: Math.max(1, num(process.env.AUDIT_BATCH_SIZE, 25)),
    flushMs: Math.max(20, num(process.env.AUDIT_FLUSH_MS, 200)),
    queueMax: Math.max(100, num(process.env.AUDIT_QUEUE_MAX, 5000)),
    fallbackFile: process.env.AUDIT_FALLBACK_FILE || path.join(ROOT, 'logs', 'audit-fallback.jsonl'),
    /**
     * 兜底文件超过这个字节数就**在运行期**触发一次回灌（原先只有开机才回灌一次）。
     * 这条补的是一个静默的取证缺口：写库失败一次 → 行落进文件 → 进程一直活着不重启 →
     * 这批留痕一直躺在文件里，日志页查不到，而界面一切正常。阈值取小等于频繁扫文件，
     * 取大等于"最多攒这么多没入库"，1MB 约等于一万多条，是个折中值。0 = 不主动触发（只开机回灌）。
     */
    fallbackReplayBytes: Math.max(0, num(process.env.AUDIT_FALLBACK_REPLAY_BYTES, 1048576)),
    /* 兜底文件自身的体积上限：超过它就把旧内容改名留档（`*.old`），防止一个坏环境把日志目录写爆。
       改名而非删除——认不出的行必须留着人工看，这条纪律不因体积而破。 */
    fallbackMaxBytes: Math.max(65536, num(process.env.AUDIT_FALLBACK_MAX_BYTES, 8388608)),
  },

  /**
   * 服务器错误日志（500 与慢请求）。为什么单独开一个文件：
   * 界面承诺"把这个编号告诉维护人员"，而编号原先只走 `console.error`——
   * 没有做 stdout 重定向时（systemd 之外随手 `node server/index.mjs` 起的就是这种），
   * 编号反查不到任何东西，承诺成了假话。落一个有界文件，让编号能被查到、慢在哪一条路径能被打出来。
   * 0 字节上限非法（下限 256KB），因为"文件写爆"比"少留几条"更糟；不记请求体与凭据。
   */
  errorLog: {
    file: process.env.ERROR_LOG_FILE || path.join(ROOT, 'logs', 'errors.log'),
    maxBytes: Math.max(262144, num(process.env.ERROR_LOG_MAX_BYTES, 4194304)),
  },

  storage: {
    driver: (process.env.STORAGE_DRIVER || 'local').toLowerCase(), // local | cloudbase
    dir: process.env.STORAGE_DIR || path.join(ROOT, 'storage'),
    cos: {
      bucket: process.env.COS_BUCKET || '',
      region: process.env.COS_REGION || '',
      prefix: process.env.COS_PREFIX || 'materials',
      // 遗留分支（不再使用的对象存储）专用：凭据只从环境变量注入，代码里绝不出现第二份
      secretId: process.env.COS_SECRET_ID || '',
      secretKey: process.env.COS_SECRET_KEY || '',
    },
    maxBytes: strictNum('UPLOAD_MAX_BYTES', 300 * 1024 * 1024, { integer: true, min: 0 }),
    allowed: (process.env.UPLOAD_EXTS || 'pdf,doc,docx,xls,xlsx,ppt,pptx,zip,rar,jpg,jpeg,png')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  },

  /**
   * PDF 线性化（Fast Web View）：**材料入库时**把 PDF 重排成"取到头部一点字节就能渲染第一页"的结构。
   *
   * 治的是这一件事：管理员上传/导入的扫描件多半没有线性化，浏览器原生查看器必须先取到文件
   * 较靠后的字节（交叉引用表在尾部）才敢画第一页，20MB 的扫描件首屏能等 20–40 秒。
   * `qpdf --linearize` 只重排对象顺序与引用表、**不重压图片**，是无损的，体积基本不变；
   * 它**不缩短整份下载时间**（那由出口带宽决定），也别把它当带宽优化开关——
   * 与 preview.bufferMaxMb（"整份取进来再给百分比"）是两条互补的路，各管首屏与各管总量。
   *
   * 三条口径由 server/services/material.mjs 的 linearizePdf() 落地，这里只定数值：
   *   · 任何一步不成都静默退回原文件，绝不因为线性化失败把上传打回 4xx/5xx；
   *   · 超过 maxMb 直接不做（大文件在导入路径上白白多一次全量读写，收益却只在首屏）；
   *   · 只处理**入库之后**的文件，存量已上传的 PDF 不会被自动重排（见部署文档）。
   */
  pdfLinearize: {
    /* 总开关。与 BACKUP_ENABLED 同一类"默认为真的开关"，一律走 boolEnv：
       照抄 .env.example 留一行空值不该把功能静默关掉（见上面 boolEnv 的注释）。 */
    enabled: boolEnv('PDF_LINEARIZE', true),
    /**
     * 外部命令。部署方可以指向别的等价工具（只要能认 `--linearize 输入 输出` 这一条约定）。
     * 允许写成"命令 + 前置参数"（`node /opt/lin/stub.mjs` 这种形态），带空格的那一段用双引号包住——
     * 这不是为了功能，而是 Windows 上 execFile 拉不起 .cmd（Node 的 CVE-2024-27980 修复后直接 EINVAL），
     * 回归脚本的桩命令必须走 `node + .mjs` 才进得来（见 scripts/check-linearize.mjs）。
     */
    cmd: (process.env.PDF_LINEARIZE_CMD || '').trim() || 'qpdf',
    /* 超过这个体积就不做。0 是有效值（等于"一份都不做"，与开关关等价，用于迁移窗口）。 */
    maxMb: Math.max(0, num(process.env.PDF_LINEARIZE_MAX_MB, 80)),
    /**
     * 单次超时（毫秒），下限 1000。真给到 0/几十毫秒等于每次都在子进程刚起来时把它杀掉，
     * 表现是"配了 qpdf 但一份也没线性化过"且界面上看不出来——与本系统防的那类静默失效同形。
     */
    timeoutMs: Math.max(1000, num(process.env.PDF_LINEARIZE_TIMEOUT_MS, 60000)),
  },

  /**
   * 系统级备份。备份仓与材料存储是两回事：材料在 COS 时备份也可以落在同一个桶的另一个前缀下，
   * 容器重启不丢——云托管的本地盘是临时的，把备份写到盘上等于没备。
   * BACKUP_STORE 留空时按环境自动选：本地 → 磁盘目录；cloudbase → 对象存储 backups/ 前缀。
   * 这里的默认值只在启动时读一次环境变量，真正生效的数值存在 backup_plan 表里（管理员可在界面改）。
   */
  backup: {
    store: (process.env.BACKUP_STORE || '').toLowerCase(),            // fs | object | ''(自动)
    dir: process.env.BACKUP_DIR || path.join(ROOT, 'backups'),
    objectPrefix: process.env.BACKUP_OBJECT_PREFIX || 'backups',
    /* 保留份数默认 3（原 14）：一届评审只有一份在用库，留 3 份足够"昨天/前天/大前天"各一次
       回退机会，再多就是磁盘与备份仓的账单；要长期留档的份请在界面点「固定」。
       这里只是首次建计划的默认值，真正生效的数值存在 backup_plan 表里，管理员可随时改。 */
    keep: Math.max(1, strictNum('BACKUP_KEEP', 3, { integer: true, min: 0 })),
    atTime: strictAtTime('BACKUP_AT_TIME', '03:30'),
    enabled: boolEnv('BACKUP_ENABLED', true),
    /**
     * 备份是否连用户上传的材料（主材料/附件 PDF）一起备。**需求方 2026-10-20 定为默认关**：
     * 材料是"体积大头且另有去处"（一台机器的库与材料同盘，把 300MB 的 PDF 每天复制三份只是把盘撑满，
     * 而盘满会让写库、上传、备份同时失败），真正必须每天保住的只有系统产生的数据
     * （库文件：届次、评审对象结构化信息、分组、任务、评分单、提交、审计、快照、账号）。
     * 材料侧的保护交给平台级手段：轻量服务器快照，或对 `storage/` 目录做单独的文件同步。
     * 要改回来：界面勾「含材料」，或这里设 `BACKUP_INCLUDE_MATERIALS=on`——含材料时体积上限与
     * 磁盘预检会一起生效（见 maxTotalGb / minFreeGb）。
     * 注意这是"出厂默认"，历史库里 `backup_plan.include_materials` 已被旧默认写成 1，
     * 由迁移 `2026-10.backup-data-only-by-default` 一次性归到新默认（管理员此后再勾的不再被动）。
     */
    includeMaterials: boolEnv('BACKUP_INCLUDE_MATERIALS', false),
    /* 单份备份的体积上限：材料总量超过它就直接失败并给原因，而不是把容器盘/内存写爆。
       0 是有意义的取值：等于一个总开关，用于存储桶还没配好、或迁移窗口里不希望任何备份落盘的时段。
       默认 8GB 只够"仅数据库"这一档；勾选含材料时必须按材料总量抬它（界面与部署文档同口径）。 */
    maxTotalGb: Math.max(0, strictNum('BACKUP_MAX_TOTAL_GB', 8, { min: 0 })),
    /**
     * 备份前要求的磁盘余量（GB）。写之前先看"剩余空间够不够这一份 + 这份余量"，
     * 不够就直接记失败并给中文原因——原先没有任何一处检查磁盘水位，盘满时表现为
     * `VACUUM INTO` 失败、上传失败、审计兜底文件写不出去，而值班看到的是三个互不相关的报错。
     * 0 = 不检查（备用云上形态用对象仓时按此关掉）。读不到水位信息时同样跳过，不臆造失败。
     */
    minFreeGb: Math.max(0, strictNum('BACKUP_MIN_FREE_GB', 2, { min: 0 })),
    /**
     * "保护份数"上限：`pinned`（界面点过「固定」）与 `pre_restore`（回退前快照）两类不参与
     * 保留策略清理，回退做得越多、仓里就越多，`BACKUP_KEEP=3` 对它们无效——原先这是无界的，
     * 一台单机上反复演练几次就能悄悄堆出十几份含材料的备份。默认 6 份，超出时淘汰最旧的保护份。
     * 0 = 不限（回到旧行为）。
     */
    protectedKeep: Math.max(0, strictNum('BACKUP_PROTECTED_KEEP', 6, { integer: true, min: 0 })),
    /* 复制材料时的并发路数：与分片上传同样给硬闸，防止一次备份把存储连接与磁盘占满 */
    copyConcurrency: Math.max(1, strictNum('BACKUP_COPY_CONCURRENCY', 3, { integer: true, min: 0 })),
    /* 定时检查周期：进程内一分钟一次，靠"今天这个时刻是否已经落过一份"去重，多实例也不会重复 */
    tickMs: Math.max(15000, strictNum('BACKUP_TICK_MS', 60000, { integer: true, min: 0 })),
    /* 定时失败后的退避分钟数：不退避的话，一个坏环境（盘满、跨盘、权限不对）会让定时器
       每分钟撞一次墙，日志与留痕被同一条错误刷满，而管理员需要知道只是"今天没备成"这一件事。 */
    retryMinutes: Math.max(1, strictNum('BACKUP_RETRY_MINUTES', 30, { integer: true, min: 0 })),
    /**
     * 备份租约（秒）：running 的备份必须在这个窗口内更新 heartbeat_at，否则开机收台才允许当它是孤儿。
     * 收台的判断是"心跳超龄 **或** 属主是本实例"——没有这一条，多实例下 B 一发布就会把 A 正在写的
     * 备份标成失败并按清单删掉它已经写好的对象（等于销毁一份有效还原点）。
     * 下限 30 秒：材料多、对象存储慢的时候一次心跳间隔可能到十几秒，太短会误杀正在干活的备份。
     */
    leaseSeconds: Math.max(30, strictNum('BACKUP_LEASE_SECONDS', 180, { integer: true, min: 0 })),
    /**
     * 回退允许的"在途请求数"上限。默认 1 —— 就是管理员自己那一次点击。
     * 回退要换掉正在被读的库文件，所以必须等到界面空闲；调大等于允许打断正在翻阅材料的专家。
     */
    quietMaxInflight: Math.max(0, strictNum('BACKUP_QUIET_MAX_INFLIGHT', 1, { integer: true, min: 0 })),
    /**
     * 换库（系统回退）前给"其它实例已在途的请求"留的排空窗口（毫秒）。
     * 共享锁只能拦住新请求，拦住不了已经进来的读写；没有这段等待，另一台实例正在写的
     * 最后几个请求会落在旧库文件上、随换库一起丢掉。默认 3000ms，单机部署不用调。
     */
    crossInstanceDrainMs: Math.max(0, strictNum('BACKUP_CROSS_INSTANCE_DRAIN_MS', 3000, { integer: true, min: 0 })),
  },

  auth: {
    secret: AUTH_SECRET,
    /**
     * 轮换期内的旧密钥：换 AUTH_SECRET 时把原值填到这里，一起发一次版本。
     * 只认新密钥的话，改一次密钥 = 全体在线专家被踢下线、正在读的预览链接全部 403，
     * 而"微小调整不打断评审"恰恰要求换密钥这件事本身不影响评审现场。
     * 会话 TTL 走完后（默认 12 小时）再发一版把这里清空，旧密钥即彻底失效。
     */
    secretPrev: process.env.AUTH_SECRET_PREV || '',
    cookieName: process.env.AUTH_COOKIE || 'grs_sid',
    /* 专家长时间连续评审，会话不得中途失效：下限锁 2 小时，默认 12 小时 */
    ttlHours: Math.max(2, strictNum('SESSION_TTL_HOURS', 12, { min: 0 })),
    maxFails: strictNum('LOGIN_MAX_FAILS', 5, { integer: true, min: 1 }),
    lockMinutes: strictNum('LOGIN_LOCK_MINUTES', 15, { min: 0 }),
    /* 登录入口独立 JSON 体上限与进程内限速；键为可信来源 IP + 账号，拒绝不进入账号锁定流程。 */
    loginBodyMaxBytes: strictNum('LOGIN_BODY_MAX_BYTES', 16 * 1024, { integer: true, min: 1024, max: 8 * 1024 * 1024 }),
    loginRateLimit: {
      enabled: boolEnv('LOGIN_RATE_LIMIT_ENABLED', true),
      windowSeconds: strictNum('LOGIN_RATE_LIMIT_WINDOW_SECONDS', 60, { integer: true, min: 1 }),
      maxAttempts: strictNum('LOGIN_RATE_LIMIT_MAX_ATTEMPTS', 60, { integer: true, min: 1 }),
      maxConcurrent: strictNum('LOGIN_RATE_LIMIT_CONCURRENCY', 3, { integer: true, min: 1 }),
      maxKeys: strictNum('LOGIN_RATE_LIMIT_MAX_KEYS', 10000, { integer: true, min: 1 }),
    },
    /**
     * 口令有效期（天）——等保二级"身份鉴别"要求鉴别信息**定期更换**，
     * 光有复杂度与"首登强制改密"是不够的：一个初始口令用三年仍然合规是不成立的。
     *
     * 默认值按环境分，与 `LOGIN_CAPTCHA` 同一条思路：**本机默认 0（不强制）**，
     * 否则开发时每次改库、每次跑回归都会被一道改密闸打断；
     * **生产默认 90 天**——比一届评审期长得多，所以不会出现"评审打到一半被要求改密"，
     * 到期也只在**下一次登录时**走已有的强制改密流程（正在打的分数不受任何影响）。
     * 显式设 0 就是彻底不强制（内部试验场、或单位另有口令管理制度时用）；
     * 空值回默认；非数字、负数或非有限值在启动时明确报错，不静默改变安全策略。
     */
    pwdMaxAgeDays: strictNum('PASSWORD_MAX_AGE_DAYS', ENV === 'local' ? 0 : 90, { min: 0 }),
    /**
     * 「没换过初始口令的账号能不能用」这一道闸，**界面与服务端合成一个开关**。
     *
     * 需求方 2026-10-20 定：评审现场以方便为先，**默认 off**——专家可以带着管理员发的初始口令一直登录、
     * 一直打分，界面只在首次登录时提示一句"建议改成自己的密码"，管理端名单里"需首次改密"的标签照常留着，
     * 谁没改过口令一眼还是看得见。等哪天要按二级等保的"首登强制改密"来验收，把本开关设 on 就一次到位：
     * 界面换成不可关闭的弹层（改完才能继续），服务端同时把未改密账号的业务接口一律 403，
     * 只留认身份 / 改密 / 退出与只读 meta（判据在 `lib/auth.mjs` 的 `pwdChangeGateBlocked()` 一处）。
     *
     * 为什么不给两个开关：一条要求拆成"界面一个、接口一个"就会出现"界面拦得住、绕开界面照样能打"，
     * 或者反过来"接口挡了人、界面还在劝他改密码"——两边各自为政时管理员无法预期现场到底卡不卡。
     *
     * `ENFORCE_PWD_CHANGE_API` 是这个名字的**旧称**（原来只管服务端那一半）。已经写了旧名的 `.env`
     * 照样生效、不会被静默降级成 off；新配置一律用新名。
     */
    // L5：两处都要用 boolEnv（空串回落到默认），否则 `ENFORCE_PWD_CHANGE=` 会把旧名
    // ENFORCE_PWD_CHANGE_API=on 静默覆盖成 off，与上面的兼容承诺相反。
    enforcePwdChange: boolEnv('ENFORCE_PWD_CHANGE', boolEnv('ENFORCE_PWD_CHANGE_API', false)),
  },

  /**
   * 登录图形验证码：挡的是"意外的高并发登录请求"（脚本误跑、页面被重复自动提交、
   * 有人在页面卡住时疯狂点登录），不是定向破解的防线，所以设计上刻意不重：
   * 一次 4 位字符、5 分钟有效、答案以哈希签进自包含票据（多实例与实例回收都不受影响）。
   *
   * 默认值按环境分：**除本机开发外一律开启**。`NODE_ENV=local` 默认关，是因为本机
   * 有四十多处自动化回归要直接打登录接口，强制每次都要人读图会让回归没法跑；
   * 而本机那台机器上并不存在"陌生流量撞登录口"这件事。部署侧（文档要求
   * NODE_ENV=production）默认就是开的，`LOGIN_CAPTCHA=on` 也能在本机显式打开做验收。
   * 无论开关与否，限次、锁定、留痕一条都不变——这道闸是加在密码校验**之前**的，
   * 关掉它只是回到原来那条"直接验密码"的路径。
   */
  captcha: {
    enabled: boolEnv('LOGIN_CAPTCHA', ENV !== 'local'),
    ttlSeconds: Math.max(60, strictNum('LOGIN_CAPTCHA_TTL_SECONDS', 300, { min: 0 })),
    /* 渐进式：连续失败到这个次数之后才要求验证码。0 是有效值（等于每次登录都要填）。
       默认 2——正常专家一辈子看不到这个框，而脚本反复撞登录口时第二次就被挡住。 */
    afterFails: Math.max(0, strictNum('LOGIN_CAPTCHA_AFTER_FAILS', 2, { integer: true, min: 0 })),
  },

  /**
   * 催办短信通道（腾讯云 SMS）。默认"开着但没配"：凭据齐了就直接发，
   * 缺任何一项就不发送、只在提醒计划上写明"未配置"——配好即生效，部署不用改代码。
   * 真要彻底关掉显式 SMS_ENABLED=off。endpoint 可指向本地假服务，签名与调用路径因此可测。
   */
  sms: {
    enabled: boolEnv('SMS_ENABLED', true),
    endpoint: process.env.SMS_ENDPOINT || 'https://sms.tencentcloudapi.com/',
    secretId: process.env.SMS_SECRET_ID || '',
    secretKey: process.env.SMS_SECRET_KEY || '',
    sdkAppId: process.env.SMS_SDK_APP_ID || '',
    signName: process.env.SMS_SIGN_NAME || '',
    templateId: process.env.SMS_TEMPLATE_ID || '',
    region: process.env.SMS_REGION || '',
  },

  preview: {    // 材料预览链接有效期（秒）。只可查看不可下载：链接短时有效 + 水印 + inline
    // 一份主材料动辄读几十分钟，票据早先的 15 分钟会在阅读中途 403，故与会话同样锁 ≥2 小时
    ttlSeconds: Math.max(7200, strictNum('PREVIEW_TTL_SECONDS', 7200, { min: 0 })),
    /**
     * 预览页"整份取进浏览器再渲染"的体积上限（MB），0 表示一律按区间取数。
     *
     * 为什么是服务端下发而不是前端写死：这件事的取舍取决于**出口带宽与机器**，是部署方说了算的数，
     * 而且界面承诺"显示百分比"就必须先确认这份文件真的会被整份取下来（见 `docs/01-业务与规则.md` §5.4）。
     * 取整个文件是为了把"黑屏 25 秒"换成"看得见的进度"；但 300MB 的材料这样会把一个标签页压满，
     * 所以只有不超过本上限的材料才走这条路，更大的仍交给浏览器查看器按页取数（它首屏更快）。
     * 云上 4Mbps 出口实测：11.4MB 全量下载 25 秒、首字节 0.27 秒，默认 60MB 覆盖常见主材料与附件。
     */
    bufferMaxMb: Math.max(0, num(process.env.PREVIEW_BUFFER_MAX_MB, 60)),
    /**
     * 浏览器端材料缓存的总容量（MB），0 = 关闭缓存、每次都重新取。
     *
     * 为什么要它（需求方 2026-10-20）：专家在一份材料上看完切到下一份、再切回来时，
     * 原先每次都会把整份 PDF 重新取一遍（整份取数那条路尤其明显，12MB 在 4Mbps 上就是 25 秒）。
     * 现在取到的字节按「查看人 + 版本 + 内容指纹」存在浏览器 IndexedDB 里，切回同一份材料直接用缓存渲染。
     * 第三项用的是票据下发的 `content_tag`（渲染那一份存储键的摘要）而**不是字节数**：同一版本行可以被
     * "同名覆盖"换成一份等长但不同的文件，用长度当内容标识就会永远命中旧字节（2026-10-22 交叉复核 #3）。
     * **这是浏览器本地缓存，不是权限**：票据与查看权仍然每次由服务端裁决"能不能取"，
     * 缓存只避免同一台机器重复下载；退出登录会整体清空（公用电脑上不把材料留给下一位）。
     * 上限是给部署方按机器内存定的：100 位专家各缓存两三份 50MB 的主材料就会吃掉可观内存，
     * 调小或设 0 都能退回去。默认 256MB 是按"同时翻三四份 60MB 级材料"估的。
     */
    cacheMaxMb: Math.max(0, num(process.env.PREVIEW_CACHE_MAX_MB, 256)),
  },

  /**
   * 汇总快照的保留份数（需求方 2026-10-20：默认最多 10 份）。
   *
   * 为什么要有上限：每点一次「生成快照」就多一份，试算与纠错的几轮下来列表会失控，
   * 而绝大多数旧快照不会再被导出。超出后**按 calc_at 从旧到新删**，但**已锁定的快照永不删除**——
   * 那是"已经报出去的那一份"，删掉等于抹掉结果。0 表示不限（只在明确要留全史的场景下用）。
   * 作用范围是**届次**：整届次与各评审组的快照共用这 10 份额度。
   */
  summary: { snapshotKeep: Math.max(0, num(process.env.SUMMARY_SNAPSHOT_KEEP, 10)) },

  /* 材料打包已流式读取材料并流式写 ZIP；总量与条目上限用于限制单次响应体积和耗时。 */
  pack: {
    /* 默认 256MB。超大包建议按评审组分批，或调大本值并评估出口带宽与响应时长。 */
    maxTotalMb: Math.max(64, strictNum('PACK_MAX_TOTAL_MB', 256, { min: 0 })),
    maxFiles: Math.max(10, strictNum('PACK_MAX_FILES', 2000, { integer: true, min: 0 })),
  },

  /* 大文件分片上传（材料包可达 GB 级）：
     分片直接落到对象存储的分块上传，不经过容器临时盘——云托管多实例时请求会分散到不同容器，
     落在本地盘的方案必须依赖"会话粘滞"才成立；分片状态由对象存储自己记，任意实例都能续传与合并。 */
  upload: {
    /* 单张 xlsx（汇总表 / 建组·评委·派发表）的上传上限。以前两个路由各自写死 20MB 与 10MB，
       而 413 的提示语引用的是另一个数字（材料单次上限 50MB）——一份 25MB 的汇总表被挡下时，
       管理员看到的提示说的是另一个限制，只会照着提示去走材料通道。现在一处定义、提示跟着实际值走。 */
    xlsxMaxBytes: Math.max(1024 * 1024, strictNum('UPLOAD_XLSX_MAX_MB', 20, { min: 0 }) * 1048576),
    xlsxMaxRows: Math.max(100, strictNum('UPLOAD_XLSX_MAX_ROWS', 20000, { integer: true, min: 0 })),
    xlsxMaxCols: Math.max(32, strictNum('UPLOAD_XLSX_MAX_COLS', 512, { integer: true, min: 0 })),
    xlsxMaxCells: Math.max(1000, strictNum('UPLOAD_XLSX_MAX_CELLS', 1000000, { integer: true, min: 0 })),
    configuredImportMaxRows: Math.max(1, strictNum('IMPORT_CONFIGURED_MAX_ROWS', 500, { integer: true, min: 0 })),
    xlsxParseTimeoutMs: Math.max(5000, strictNum('UPLOAD_XLSX_PARSE_TIMEOUT_MS', 30000, { integer: true, min: 0 })),
    assignSyncMaxTasks: Math.max(1, strictNum('ASSIGN_SYNC_MAX_TASKS', 2000, { integer: true, min: 0 })),
    /* 压缩包"一次请求"的上限，与单文件上限是两回事，必须分开：
       单个主材料 PDF 可以到 300MB（storage.maxBytes / 届次参数 material_max_mb），
       但一次导入装的是几十项评审对象的文件，包体很容易超过 300MB。
       包超过本阈值不在内存里整份收（multer memoryStorage + 整份 zip 解析），
       而是自动改走分片续传 + 分批导入那条流式通道（上限 packageMaxBytes）。
       300MB 的单文件是"个别文件才碰得到"的少数情况，为它做流式改造不划算；
       而"包"是常态就会大的东西，所以常态走流式、少数走内存。 */
    packageDirectMaxBytes: Math.max(1024 * 1024, strictNum('UPLOAD_PACKAGE_DIRECT_MAX_MB', 50, { min: 0 }) * 1048576),
    chunkMaxBytes: Math.max(64 * 1024, strictNum('UPLOAD_CHUNK_MAX_BYTES', 8 * 1024 * 1024, { integer: true, min: 0 })),
    packageMaxBytes: Math.max(1024 * 1024, strictNum('UPLOAD_PACKAGE_MAX_BYTES', 4 * 1024 * 1024 * 1024, { integer: true, min: 0 })),
    sessionTtlHours: Math.max(1, strictNum('UPLOAD_SESSION_TTL_HOURS', 24, { min: 0 })),
    /* 过期会话回收的间隔（分钟）。以前只在"有人新建/查询会话"时顺手回收，
       于是被关掉的浏览器留下的半成品永远占着暂存分片（对象存储按量计费，且界面上看不见）。 */
    gcEveryMinutes: Math.max(1, strictNum('UPLOAD_GC_MINUTES', 10, { integer: true, min: 1 })),
    /* 同时在写的分片数上限：本地驱动要落盘、COS 侧要攒缓冲，给个硬闸防止内存与磁盘被打满 */
    partConcurrency: Math.max(1, strictNum('UPLOAD_PART_CONCURRENCY', 6, { integer: true, min: 1 })),
    partWaitMs: Math.max(1000, strictNum('UPLOAD_PART_WAIT_MS', 15000, { integer: true, min: 0 })),
    partQueueMax: Math.max(1, strictNum('UPLOAD_PART_QUEUE_MAX', 64, { integer: true, min: 1 })),
    /* 合并后供 zip 按需读取时的块大小（越大往返越少，越小越省内存） */
    readRangeBytes: Math.max(64 * 1024, strictNum('UPLOAD_READ_RANGE_BYTES', 1024 * 1024, { integer: true, min: 1 })),
  },

  /* 压缩包导入的解压防护（zip bomb）：请求体上限之外，再限解压后总字节、条目数与单文件体积。
     分片上传 + 流式取条目后，总量上限可以给到 GB 级（内存占用与包大小无关），
     但单个条目仍要设上限：一次只解一条，条目多大就驻留多少。 */
  unzip: {
    /* 开源版本只解 ZIP：RAR 解压链路（node-unrar-js / WASM）已整体移除，
       相关配置键（RAR_EXTRACT_TIMEOUT_MS / ARCHIVE_TMP_DIR）随之取消。
       恢复方法见 server/lib/archive.mjs 顶部注释。 */
    maxTotalMb: Math.max(64, num(process.env.UNZIP_MAX_TOTAL_MB, 4096)),
    maxEntries: Math.max(10, num(process.env.UNZIP_MAX_ENTRIES, 8000)),
    maxEntryMb: Math.max(1, num(process.env.UNZIP_MAX_ENTRY_MB, 512)),
  },

  seed: bool(process.env.SEED_ON_START, false),
};

/**
 * 签名密钥为空时一律不许启动。空密钥不会报错，只会让"签出去的票据自己验不过"——
 * 登录 200、下一次请求 401，界面表现是"点登录没反应"，查半天也查不到原因，所以必须在启动这一步拦下。
 */
if (!config.auth.secret) {
  throw new Error('AUTH_SECRET 未配置：签名密钥为空会导致登录后立刻 401（本地开发可不设，会自动用开发密钥）');
}
if (config.auth.secret === DEV_SECRET && config.env !== 'local') {
  throw new Error('AUTH_SECRET 仍为开发默认值，禁止在非 local 环境启动');
}
if (config.env === 'local' && config.auth.secret === DEV_SECRET) {
  console.warn('[config] 本地开发密钥生效（AUTH_SECRET 未设置）：仅限本机调试，评审现场部署必须显式配置密钥');
}
if (config.auth.secretPrev) {
  if (config.auth.secretPrev === config.auth.secret) {
    throw new Error('AUTH_SECRET_PREV 与 AUTH_SECRET 相同：轮换密钥必须是两个不同的值，请填写换掉之前的那一把');
  }
  if (config.auth.secretPrev === DEV_SECRET && config.env !== 'local') {
    throw new Error('AUTH_SECRET_PREV 是开发默认值：生产环境不接受用它签发的会话与预览票据');
  }
}

/**
 * 存储驱动同样在启动这一步拦下，**不许"认不出来就退回本地"**。
 * 退到 localDriver 在本地无所谓，在云托管上是灾难：容器盘是临时的、重启即清空、多实例互相看不见，
 * 于是材料与备份都写到容器盘里，界面全程报"上传成功、备份成功"，下一次发布一份都不剩。
 * `STORAGE_DRIVER=cos`（打错）、多个空格、大小写以外的笔误都属于这一类。
 */
if (!['local', 'cloudbase'].includes(config.storage.driver)) {
  throw new Error(`STORAGE_DRIVER 只接受 local 或 cloudbase，当前是「${process.env.STORAGE_DRIVER}」。`
    + '认不出来就退回本地会把材料写进容器的临时盘，因此拒绝启动');
}
if (config.storage.driver === 'cloudbase' && (!config.storage.cos.bucket || !config.storage.cos.region)) {
  throw new Error('STORAGE_DRIVER=cloudbase 但 COS_BUCKET / COS_REGION 未配置：材料要写到哪个桶都说不清，拒绝启动');
}
/* 备份仓与材料存储是两回事，但判错的方式一样：显式写了却不认识，就不能"猜一个" */
if (config.backup.store && !['fs', 'object'].includes(config.backup.store)) {
  throw new Error(`BACKUP_STORE 只接受 fs、object 或留空（留空=按环境自动），当前是「${process.env.BACKUP_STORE}」`);
}
/**
 * `RAR_EXTRACT_CMD` 这个键在历史版本里就已撤掉（外部 7z/unrar 会绕过解压前的清单核验与条目名净化），
 * 开源版本更进一步：RAR 解压能力整体移除。老的 `.env` 里若还留着这一行，这里不"悄悄忽略"而是拒绝启动，
 * 免得部署方以为自己配了系统解压器、真出问题时两头对不上。值为空或没写都照常启动。
 */
if ((process.env.RAR_EXTRACT_CMD || '').trim()) {
  throw new Error('RAR_EXTRACT_CMD 已移除（且开源版本已整体移除 RAR 解压能力）：'
    + '请删掉这一行。材料包请统一压缩为 .zip 后上传');
}

export default config;
