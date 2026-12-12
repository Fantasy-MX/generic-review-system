/**
 * 架构体检（不连生产、不改功能）：把"架构上必须成立的性质"变成断言。
 *
 * 为什么单独一个脚本而不是塞进现有检查：这些性质跨模块、跨文件，且大多是"结构约束"而不是行为——
 * 行为测试全绿也拦不住有人把业务逻辑搬错层、把多实例不变量悄悄去掉。
 *
 *   A 依赖方向与循环   lib 不许反向依赖 services/modules；services 不许依赖 modules；server 内不许有导入环
 *   B 多实例不变量     备份租约（run_host + heartbeat_at）两份 schema 都有、收台只收"自己的或心跳超龄的"；
 *                      day_key 唯一索引在位；导入条目靠条件 UPDATE 认领（不是先查后写）
 *   C 兜底闭环         审计兜底文件必须有回灌实现且在开机路径里被调用（需求 §十一 承诺"供回灌"）
 *   D 配置不外漏       config.mjs 里读的每个环境变量都能在 .env.example 或部署文档里查到
 *   E 前端出口单一     除白名单里的二进制/票据两类请求，界面不许绕过 api.js 直接 fetch
 *   F 运行时实测       真跑一次"兜底 → 回灌"与"两个实例同时在跑备份时开机收台"
 *
 * 用法：node scripts/check-architecture.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-arch-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'arch.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUDIT_FALLBACK_FILE = path.join(TMP, 'logs', 'audit-fallback.jsonl');
process.env.AUTH_SECRET = 'arch-test-secret';
process.env.BACKUP_INSTANCE_ID = 'arch-self';

let passed = 0, failed = 0;
const ok = (name, cond, info = '') => {
  cond ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + name + (info ? ' ' + info : '')))
    : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + name + (info ? ' ' + info : '')));
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const filesUnder = dir => {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : p.endsWith('.mjs') && out.push(p); } };
  walk(path.join(ROOT, dir));
  return out;
};

/* ================= A 依赖方向与循环 ================= */
head('A. 依赖方向与循环');
{
  const files = filesUnder('server');
  const g = new Map();
  for (const f of files) {
    const deps = new Set();
    for (const m of stripComments(read(path.relative(ROOT, f))).matchAll(/(?:from\s+|import\s*\(\s*)'(\.[^']+)'/g)) {
      const r = path.resolve(path.dirname(f), m[1]);
      if (files.includes(r)) deps.add(r);
    }
    g.set(f, deps);
  }
  const rel = p => path.relative(ROOT, p).split(path.sep).join('/');
  const bad = [];
  for (const [f, deps] of g) {
    const from = rel(f);
    for (const d of deps) {
      const to = rel(d);
      if (/^server\/lib\//.test(from) && /^server\/(services|modules)\//.test(to)) bad.push(`${from} → ${to}`);
      if (/^server\/services\//.test(from) && /^server\/modules\//.test(to)) bad.push(`${from} → ${to}`);
      if (/^server\/db\//.test(from) && /^server\/(modules)\//.test(to)) bad.push(`${from} → ${to}`);
    }
  }
  ok('依赖方向不反转（lib 不依赖业务层、services 不依赖路由）', bad.length === 0, bad.slice(0, 3).join(' | '));

  const state = new Map(), cycles = [], stack = [];
  const visit = n => {
    state.set(n, 1); stack.push(n);
    for (const d of (g.get(n) || [])) {
      if (state.get(d) === 1) cycles.push(stack.slice(stack.indexOf(d)).map(rel).join(' → '));
      else if (!state.get(d)) visit(d);
    }
    stack.pop(); state.set(n, 2);
  };
  for (const f of files) if (!state.get(f)) visit(f);
  /* 环一旦成立，模块顶层的初始化顺序就取决于"谁先被 import"——
     这类问题不会在单实例本地暴露，只会在某次改动后随机炸出一个 undefined。 */
  ok(`server 内无导入环（${files.length} 个模块）`, new Set(cycles).size === 0, [...new Set(cycles)].slice(0, 2).join(' | '));
}

/* ================= B 多实例与重启不变量 ================= */
head('B. 多实例与重启不变量');
{
  const sq = read('db/schema.sqlite.sql');
  ok('备份租约两列在建表脚本里都在（run_host / heartbeat_at）',
    ['run_host', 'heartbeat_at'].every(c => sq.includes(c)));
  ok('定时幂等唯一索引在位（day_key）', /UNIQUE \(day_key\)/.test(sq));

  const svc = stripComments(read('server/services/backup.mjs'));
  ok('收台只收"本实例的或心跳超龄的"running 备份（不销毁别的实例正在写的还原点）',
    /run_host IS NULL OR run_host = \?/.test(svc) && /heartbeat_at IS NULL OR heartbeat_at < \?/.test(svc),
    'recoverStaleRuns');
  ok('备份进行中会周期性报心跳', /const beat = async/.test(svc) && /await beat\(\)/.test(svc) && /await beat\(true\)/.test(svc));
  ok('实例身份来自配置而不是硬编码（可被 BACKUP_INSTANCE_ID 指定）',
    /BACKUP_INSTANCE_ID/.test(read('server/config.mjs')) && /instanceId/.test(svc));

  const imp = stripComments(read('server/services/import-job.mjs'));
  ok('导入条目按条件 UPDATE 认领（两个管理员同时点"继续"不会重复写同一份）',
    /UPDATE import_job_item SET status='doing'[\s\S]{0,120}WHERE id=\? AND status='pending'/.test(imp));
  ok('覆盖表态是"比较并交换"写回（不是先查后写）',
    /UPDATE import_job SET stats_json=\?, updated_at=\? WHERE id=\? AND COALESCE\(stats_json/.test(imp));

  const sum = stripComments(read('server/services/summary.mjs'));
  ok('快照序号在事务内取（并发点生成不会撞同一个号）',
    /let seq = 0/.test(sum) && /await db\.tx\(async t => \{[\s\S]*?MAX\(seq_no\)[\s\S]*?seq = \(seqRow/.test(sum));
}

/* ================= C 兜底闭环 ================= */
head('C. 审计兜底必须能回灌');
{
  const aud = stripComments(read('server/lib/audit.mjs'));
  const idx = read('server/index.mjs');
  ok('存在回灌实现（replayAuditFallback）', /export async function replayAuditFallback/.test(aud));
  ok('开机路径真的调用它（只写不读等于没兜底）', /replayAuditFallback\(\)/.test(idx));
  ok('回灌先把文件挪走再逐条插（并发新失败的行不会被截掉）',
    /\.replaying/.test(aud) && /fs\.renameSync\(file, inflight\)/.test(aud) && /appendFileSync\(file, rest/.test(aud));
  ok('兜底记录带来源地址（回灌后不留空 ip 列）', /ip: req\?\.clientIp/.test(aud));
  ok('需求文档写的"供回灌"与代码一致', /回灌/.test(read('docs/02-系统设计.md')));
}

/* ================= D 配置不外漏 ================= */
head('D. 每个环境变量都查得到');
{
  const cfg = read('server/config.mjs');
  const names = [...new Set([...cfg.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)].map(m => m[1]))];
  const example = read('.env.example');
  const docs = ['docs/01-业务与规则.md', 'docs/02-系统设计.md', 'docs/03-接口清单.md', 'docs/04-运行与部署.md', 'docs/05-开发与质量.md', 'README.md']
    .map(f => { try { return read(f); } catch { return ''; } }).join('\n');
  const missing = names.filter(n => !example.includes(n) && !docs.includes(n));
  ok(`config.mjs 读的 ${names.length} 个环境变量都有文档（.env.example 或部署/运行文档）`,
    missing.length === 0, `缺：${missing.join(', ')}`);
}

/* ================= E 前端出口单一 ================= */
head('E. 界面请求出口');
{
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : p.endsWith('.js') && files.push(p); } };
  walk(path.join(ROOT, 'web/js'));
  /* diag.js 是排障自检页：故意用裸 fetch 并逐阶段计时/读状态码，还要在"接口本身可能坏"的场景下工作，
     不能依赖 api.js 的统一错误包络（那是被诊断的对象之一） */
  const ALLOW = ['web/js/api.js', 'web/js/upload.js', 'web/js/preview.js', 'web/js/diag.js'];   // 分片 PUT 原始字节、票据换取、预览诊断
  const strays = [];
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    if (ALLOW.includes(rel)) continue;
    if (/\bfetch\(/.test(stripComments(fs.readFileSync(f, 'utf8')))) strays.push(rel);
  }
  ok('除白名单外没有绕过 api.js 的 fetch（错误包络与凭据策略才有一处口径）', strays.length === 0, strays.join(', '));
}

/* ================= F 运行时实测 ================= */
head('F. 运行时实测（真跑一遍）');
{
  const { initDb, migrate, db } = await import('../server/db/index.mjs');
  await initDb(); await migrate();
  const { bootstrap } = await import('../server/db/bootstrap.mjs');
  await bootstrap();
  const config = (await import('../server/config.mjs')).default;
  const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
  ok('安全闸：库/存储/备份仓/兜底文件都在临时目录内',
    inside(config.db.file) && inside(config.storage.dir) && inside(config.backup.dir) && inside(config.audit.fallbackFile));

  /* F1 兜底 → 回灌：写两行（其中一行是坏 JSON），只有好的那条该进库，坏的那条该留在文件里 */
  const { replayAuditFallback, writeAuditFallback } = await import('../server/lib/audit.mjs');
  writeAuditFallback({ action: 'arch.probe', objectType: 'system', objectId: 'p1', objectLabel: '探针', batchId: null, actor: null, role: 'system', detail: { n: 1 }, ip: '10.1.2.3' });
  fs.appendFileSync(config.audit.fallbackFile, '{这行不是合法 JSON\n');
  const before = Number((await db.get('SELECT COUNT(*) c FROM audit_log')).c);
  const r1 = await replayAuditFallback();
  const after = Number((await db.get('SELECT COUNT(*) c FROM audit_log')).c);
  const row = await db.get("SELECT action, ip, detail_json FROM audit_log WHERE action='arch.probe'");
  ok('兜底文件里的审计被回灌进库（数量对得上、来源地址没丢）',
    r1.replayed === 1 && after - before === 1 && row?.ip === '10.1.2.3', `回灌 ${r1.replayed} 条 · 库里 +${after - before}`);
  ok('认不出的行留在文件里等人工看（不静默丢弃）',
    r1.left === 1 && fs.existsSync(config.audit.fallbackFile) && fs.readFileSync(config.audit.fallbackFile, 'utf8').includes('不是合法 JSON'),
    `left=${r1.left}`);
  const r2 = await replayAuditFallback();
  ok('重复回灌不产生第二条（成功的已移走，只剩坏行）', r2.replayed === 0 && r2.left === 1, `第二次 ${r2.replayed}/${r2.left}`);

  /* F2 收台不许误杀：本实例的、心跳超龄的该收；别的实例正在心跳的绝不能收（收了会删它的对象） */
  const fresh = new Date();
  const stale = new Date(Date.now() - (config.backup.leaseSeconds + 120) * 1000);
  const fmt = d => [d.getFullYear(), '-', String(d.getMonth() + 1).padStart(2, '0'), '-', String(d.getDate()).padStart(2, '0'),
    ' ', String(d.getHours()).padStart(2, '0'), ':', String(d.getMinutes()).padStart(2, '0'), ':', String(d.getSeconds()).padStart(2, '0')].join('');
  const ins = async (id, host, hb) => db.run(
    'INSERT INTO backup_record (id,kind,scope,status,store,prefix,db_driver,created_at,run_host,heartbeat_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [id, 'manual', 'data', 'running', 'fs', `${id}/`, 'sqlite', fmt(stale), host, hb]);
  await ins('peer-live-1', 'another-instance', fmt(fresh));
  await ins('peer-dead-1', 'another-instance', fmt(stale));
  await ins('legacy-1', null, null);
  const { backup } = { backup: await import('../server/services/backup.mjs') };
  const rec = await backup.recoverStaleRuns();
  const st = id => db.get('SELECT status FROM backup_record WHERE id=?', [id]);
  ok('别的实例正在心跳的备份没被本机收台判死', (await st('peer-live-1'))?.status === 'running', `peer-live=${(await st('peer-live-1'))?.status}`);
  ok('心跳超龄的与没有属主的（旧数据）照旧收掉',
    (await st('peer-dead-1'))?.status === 'failed' && (await st('legacy-1'))?.status === 'failed' && rec.backups >= 2,
    `收台 ${rec.backups} 份`);

  /* F3 收台不许删掉还活着的那份的内容 */
  ok('被收台的份不占 day_key（当天还能再试），活着的份保持原样',
    (await db.get('SELECT day_key FROM backup_record WHERE id=?', ['peer-dead-1']))?.day_key === null
    && (await st('peer-live-1'))?.status === 'running');
}

/* ================= G 权限收紧不许有窗口 ================= */
head('G. 预览票据绑定账号（停用/降级不能等两小时）');
{
  const auth = stripComments(read('server/lib/auth.mjs'));
  const mat = stripComments(read('server/modules/material.routes.mjs'));
  const sign = (auth.match(/export function signPreview[\s\S]*?\n}/) || [''])[0];
  ok('签票只绑定具体账号，票面不写"角色"（写角色=停用后旧票仍可读全文）',
    !!sign && /e: accountId/.test(sign) && !/'admin'/.test(sign), sign.replace(/\s+/g, ' ').slice(0, 60));
  ok('发票处传的是 req.account.id 与口令版本（管理员也带自己的 id）',
    /signPreview\(ver\.id, req\.account\.id, req\.account\.pwd_updated_at\)/.test(mat)
    && !/role === 'expert' \? req\.account\.id/.test(mat));
  ok('取流时无条件按票面账号回库确认（不再给管理员开"不查"的分支）',
    /AND status = 'active'", \[claim\.e\]\)/.test(mat) && !/claim\.e !== 'admin'/.test(mat));
  ok('确认后仍过一遍查看权判定（角色被降为专家的旧票立即落到分配关系上）',
    /const access = await canView\(acc, ver\.project_id\)/.test(mat));
}

console.log(`\n架构体检：${passed} 通过 / ${failed} 失败`);

try { const { drainDb } = await import('../server/db/index.mjs'); await drainDb(); } catch { /* 已经关了就忽略 */ }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
process.exit(failed ? 1 : 0);
