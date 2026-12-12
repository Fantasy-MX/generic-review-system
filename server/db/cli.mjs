import fs from 'node:fs';
import path from 'node:path';
import { initDb, migrate, reset, db } from './index.mjs';
import config from '../config.mjs';
import { seed } from './seed.mjs';
import { seedGenericFixtures } from './generic-fixtures.mjs';
import { runDataMigrations, appliedMigrations, DATA_MIGRATIONS } from './migrations.mjs';
import { hashPasswordAsync, checkPasswordPolicy, genPassword, invalidateAccountCache } from '../lib/auth.mjs';
import { auditSystem } from '../lib/audit.mjs';
import { nowStr, clean } from '../lib/util.mjs';

const cmd = process.argv[2] || 'migrate';
await initDb();

/* ==================== 用法 ====================
 * 单独抽成一个常量，让 `admin-password` 的参数错误与"未知命令"两处都能把**同一份**说明打全，
 * 而不是各写一句、改了一处漏另一处。
 */
const USAGE = `用法: node server/db/cli.mjs <命令> [参数]

  migrate                              建表并跑该跑的数据升级（与开机同一套账）
  reset [--purge-files]                重建全部表；本地材料必须显式带 --purge-files 才清
  seed [--force]                       写入演示数据
  generic-seed [--force]               写入两类通用评审端到端夹具（同 code 默认跳过）
  status                               看表、行数与数据升级台账
  admin-password <登录名> [新口令] [--generate|--stdin]
                                       管理员口令找回（界面上的「重置密码」只认专家账号，
                                       管理员口令丢了原先只能手工改库——那既不留痕也不作废缓存）
                                       · 不给新口令：本机按现有复杂度规则随机生成一个，只打印这一次
                                       · 生产环境（NODE_ENV=production）必须显式带新口令、
                                         或显式加 --generate，否则拒绝执行（防一条命令悄悄改掉口令）
                                       · --stdin：新口令从标准输入读，不进 shell 历史也不进进程命令行
                                       · 改完一并做四件事：置为须改密、清失败计数与锁定、
                                         更新口令时间、作废该账号的鉴权缓存，并落一条审计
                                       · 库里存的是散列：本命令读不出也打不出**原来**的口令，
                                         只可能打印新生成的那一份`;

/**
 * 换密钥（AUTH_SECRET）这件事对"可回看的初始口令"的影响必须在这里写明，而不是等人踩到才发现：
 * `account.pwd_enc` 是用**当前** `AUTH_SECRET` 派生的密钥密封的（见 lib/auth.mjs 的 sealPassword），
 * 密钥一换就永久解不开，而 `unsealPassword()` 的失败形态是**返回 null、不抛错**——
 * 界面上表现为"该专家已自行修改过密码，系统无法再查看"，看着像数据本来如此，其实是密钥对不上。
 * 尚未改密的专家那份口令因此只能批量重发，所以提醒排在用法里。
 */
const USAGE_NOTES = `
  ⚠ 换 AUTH_SECRET 之前，先确认全部专家都已经把初始口令改成自己的：
    那份"可回看的初始口令"密封自当前密钥，换了密钥就再也解不开（解不开只回 null，不报错），
    届时要接管只能批量重置口令。带旧密钥的一份可以填进 AUTH_SECRET_PREV 让会话不断，
    但那道闸只管会话签名，管不了已换密钥的 pwd_enc。`;

/**
 * 清空本地材料文件：库重建后这些 PDF 就成了无主文件，留着只会占盘且无从核对。
 * 必须显式带 --purge-files 才执行——材料是真实业务资产，绝不允许"顺手删掉"，
 * 云存储（cloudbase）驱动下也不动，交由对象存储生命周期策略管理。
 */
function purgeLocalFiles() {
  if (config.storage.driver !== 'local') return { skipped: `存储驱动为 ${config.storage.driver}，不清理远端文件` };
  const dir = config.storage.dir;
  if (!fs.existsSync(dir)) return { removed: 0, dirs: 0, dir };
  let removed = 0, dirs = 0;
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  for (const f of entries) {
    if (!f.isFile()) continue;
    // 注意：Dirent 的 parentPath 只是父目录，必须再拼上自身 name 才是文件路径
    fs.rmSync(path.join(f.parentPath || dir, f.name));
    removed += 1;
  }
  // 由深到浅清理空目录，留下根目录本身
  for (const f of entries.filter(x => x.isDirectory()).reverse()) {
    const p = path.join(f.parentPath || dir, f.name);
    try { if (fs.readdirSync(p).length === 0) { fs.rmdirSync(p); dirs += 1; } } catch { /* 已随父目录删除 */ }
  }
  return { removed, dirs, dir };
}

/**
 * 从标准输入读一行口令。为什么非要这一条路：口令写在命令行参数里会进 shell 历史，
 * 也会出现在 `ps` / 任务管理器的进程命令行里；`--stdin` 两头都不留。
 * 交互终端里读的是同样一行（终端会回显，屏幕旁有人时请自己注意）。
 * 15 秒读不到就按"没读到"处理，免得管道没关时把一条命令挂在那里。
 */
function readStdinOneLine() {
  return new Promise(resolve => {
    let buf = '';
    const done = () => {
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      resolve(buf.split(/\r?\n/)[0].trim());
    };
    const timer = setTimeout(done, 15000);
    timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { buf = (buf + d).slice(0, 4096); if (buf.includes('\n')) done(); });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

/**
 * 管理员口令找回（第 12 项）。
 *
 * 原先系统里只有两条路：库里没有管理员时开机引导建一个，以及界面上的「重置密码」——
 * 而后者按 `role='expert'` 取账号（`modules/expert.routes.mjs`），管理员口令一丢就只能手工改库：
 * 既没有复杂度校验、不清失败计数与锁定、不作废鉴权缓存，也不留一条痕。这一条把这些补齐。
 *
 * 口令的四条纪律：
 *   ① 库里存的是散列，本命令读不出也打不出**原来**的口令；
 *   ② 只有系统生成的那一份会打印，且只打印一次；调用方自己给的口令一律不回显；
 *   ③ 不写进任何日志文件（stdout 之外不落盘），`--stdin` 让它连 shell 历史都不进；
 *   ④ 生产环境不给显式来源就拒绝执行。
 */
async function adminPassword() {
  const die = msg => { console.error(`[admin-password] ${msg}`); process.exitCode = 1; return false; };
  const rest = process.argv.slice(3);
  const flags = rest.filter(x => x.startsWith('--'));
  const args = rest.filter(x => !x.startsWith('--'));
  const unknown = flags.filter(f => f !== '--generate' && f !== '--stdin');
  if (unknown.length) return die(`不认识的开关：${unknown.join(' ')}\n${USAGE}${USAGE_NOTES}`);
  if (flags.includes('--stdin') && flags.includes('--generate')) return die(`--stdin 与 --generate 只能选一个。\n${USAGE}`);
  if (flags.includes('--stdin') && args[1] !== undefined) return die(`--stdin 与新口令只能选一个：标准输入里那一行就是新口令。\n${USAGE}`);
  if (flags.includes('--generate') && args[1] !== undefined) return die(`--generate 与显式新口令只能选一个。\n${USAGE}`);

  const login = clean(args[0] || '', 64);
  if (!login) return die(`缺少登录名。\n${USAGE}${USAGE_NOTES}`);

  const acc = await db.get('SELECT id, login_name, name, role, status FROM account WHERE login_name = ?', [login]);
  if (!acc) return die(`库里没有登录名为「${login}」的账号：本命令只改已有账号的口令，不建号`
    + '（首个管理员由开机引导按 ADMIN_INIT_PASSWORD 创建，生产环境不给这一行会拒绝启动）。');
  if (acc.role !== 'admin') return die(`「${acc.login_name}」的角色是「${acc.role}」，不是管理员：`
    + '专家口令请走管理端「专家管理 → 重置密码」（那里有权限判定与留痕），本命令只管管理员账号，避免变成一条绕过界面的通用改密后门。');

  /* 新口令的三种来源，每一种都是调用方显式动作；一个都没给时：生产拒绝、本机按复杂度规则生成。 */
  let pwd = '', from = '';
  if (flags.includes('--stdin')) {
    const line = await readStdinOneLine();
    if (!line) return die('--stdin 没读到内容。用法示例：printf "%s" "$新口令" | node server/db/cli.mjs admin-password admin --stdin');
    pwd = line; from = 'stdin';
  } else if (args[1] !== undefined && String(args[1]) !== '') {
    pwd = String(args[1]); from = 'argv';
  } else if (flags.includes('--generate') || config.env !== 'production') {
    pwd = genPassword(); from = 'generated';
  } else {
    return die('生产环境必须显式给新口令（命令行参数，或 --stdin 从标准输入读一行），或显式加 --generate 让系统生成一个：'
      + '既不给口令又不加开关，等于一条命令悄悄改掉管理员口令，太容易误操作。');
  }

  const why = checkPasswordPolicy(pwd);
  if (why) return die(`新口令不符合系统复杂度规则：${why}（口令本身不回显、不写日志）`);

  const at = nowStr();
  const { salt, hash } = await hashPasswordAsync(pwd);
  /* pwd_enc 一并清空：「可回看的初始口令」那套存储只服务专家转交（查看口 /api/experts/:id/credential
     按 role='expert' 取人），管理员口令没有正当的查看方，多留一份可解副本只是多一处暴露面。 */
  await db.run(`UPDATE account SET password_hash = ?, password_salt = ?, pwd_enc = NULL,
      must_change_pwd = 1, failed_count = 0, locked_until = NULL, pwd_updated_at = ?, updated_at = ? WHERE id = ?`,
    [hash, salt, at, at, acc.id]);
  /* 鉴权缓存要作废，否则界面还显示"已改密"。这一条的边界必须写明：那份缓存在进程内
     （lib/authz-cache.mjs），本命令是另一个进程，invalidate 只保证"本进程之后读到的是新状态"；
     正在跑的实例靠 TTL 自然过期（AUTH_CACHE_TTL_MS，默认 4 秒、上限 30 秒），
     所以口令改动的可见性有一个秒级窗口——这是进程内缓存的固有代价，不是漏做。 */
  invalidateAccountCache(acc.id);
  /* 留痕：CLI 没有 req，走 audit() 现成的兜底路径 auditSystem()（角色记 system、actor 记空、
     来源地址记空），不改 lib/audit.mjs。动作键复用已登记的 auth.change_password，不新增键。 */
  await auditSystem({
    action: 'auth.change_password', objectType: 'account', objectId: acc.id, objectLabel: acc.name,
    detail: {
      login_name: acc.login_name,
      source: from === 'generated' ? 'system_generated' : 'admin_assigned',
      note: 'server/db/cli.mjs admin-password（管理员口令找回）',
    },
  });

  console.log(`[admin-password] 已重置管理员「${acc.name}（${acc.login_name}）」的登录口令：`
    + `下次登录必须先改密（must_change_pwd=1），失败计数与临时锁定已清零，口令时间记为 ${at}。`);
  if (acc.status !== 'active') console.log(`[admin-password] 注意：该账号状态是「${acc.status}」，停用状态下仍然登录不了，请先在界面把它启用。`);
  if (from === 'generated') {
    console.log(`[admin-password] 新生成的口令（只打印这一次，请立刻当面转交）：\n    ${pwd}`);
    console.log('[admin-password] 别把它抄进日志、工单或聊天记录；系统里只存散列，事后连管理员自己也回看不了。');
  } else {
    console.log('[admin-password] 新口令按传入值落库，未回显。');
  }
  console.log('[admin-password] 正在运行的实例最多再等一个鉴权缓存 TTL（默认 4 秒）才会读到「须改密」；重启实例可立即生效。');
  return true;
}

if (cmd === 'migrate') {
  const r = await migrate();
  const m = await runDataMigrations();                // 建表之后接着把该跑的数据升级跑掉（与启动时同一套账）
  console.log('[migrate] 完成', r, '本次执行的数据升级:', m.applied.map(x => x.id), `已记账 ${m.skipped} 条`);
} else if (cmd === 'reset') {
  const r = await reset();
  console.log('[reset] 已重建全部表', r);
  if (process.argv.includes('--purge-files')) {
    console.log('[reset] 材料文件清理:', JSON.stringify(purgeLocalFiles()));
  } else {
    console.log('[reset] 提示：本地材料文件未删除（如需一并清空请加 --purge-files）');
  }
} else if (cmd === 'seed') {
  const r = await seed({ force: process.argv.includes('--force') });
  console.log('[seed]', JSON.stringify(r, null, 2));
} else if (cmd === 'generic-seed') {
  await migrate();
  const { bootstrap } = await import('./bootstrap.mjs');
  const boot = await bootstrap();
  if (boot.admin.refused) throw new Error(boot.admin.reason);
  const r = await seedGenericFixtures({ force: process.argv.includes('--force') });
  console.log('[generic-seed]', JSON.stringify(r, null, 2));
} else if (cmd === 'admin-password') {
  await adminPassword();
} else if (cmd === 'status') {
  const rows = await db.all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  console.log('[status] 表数量:', rows.length);
  for (const t of rows.map(x => x.name || Object.values(x)[0])) {
    const c = await db.get(`SELECT COUNT(*) AS c FROM ${t}`);
    if (c?.c) console.log(`  ${t}: ${c.c}`);
  }
  const done = await appliedMigrations();
  console.log('[status] 数据升级:', done.length ? done.map(m => `${m.id}@${m.applied_at}`).join(' ') : '（无，登记表为空）');
  const pending = DATA_MIGRATIONS.filter(m => !done.some(d => d.id === m.id));
  if (pending.length) console.log('[status] 待执行:', pending.map(m => m.id).join(' '));
} else {
  console.log(`${USAGE}${USAGE_NOTES}`);
  process.exitCode = 1;
}
/* 退出码要如实反映结果：原先这里硬写 process.exit(0)，把上面各条 process.exitCode = 1 全盖掉了，
   于是"命令写错""口令不合复杂度""生产环境缺显式口令"这些失败在调用方（脚本、CI、systemd）
   看来都是 0——一条没干成事的命令报成功，比报错更难查。 */
process.exit(Number(process.exitCode) || 0);
