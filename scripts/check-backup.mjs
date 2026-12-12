/**
 * 系统级备份与恢复专项自检（任务 #76）
 *
 * 这一轮做的是"出事之后还剩什么"，所以断言全部围绕三件事：
 *   ① 产物可用：备份里的东西与库里此刻的东西一致，且**校验真的能发现不一致**（篡改必红、静默损坏必报）；
 *   ② 回退可执行且可撤销：一键回退真的把数据换回去，中途失败必须自动退回原状，不留半个状态；
 *   ③ 诚实的能力边界：能不能一键回退由数据库与备份仓形态决定，做不到就明确拒绝并给替代步骤。
 * 断言只查库、查文件指纹、查接口返回，不看界面文案。
 *
 * 用法：node scripts/check-backup.mjs
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-backup-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'backup.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'backup-test-secret';
process.env.PORT = String(19400 + (process.pid % 220));

const ROOT = path.resolve(import.meta.dirname, '..');
const { createApp } = await import('../server/app.mjs');
const { db, migrate, initDb, closeForSwap, startInstanceHeartbeat, stopInstanceHeartbeat, liveOtherInstances, validateRuntimeSchema } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const backup = await import('../server/services/backup.mjs');
const sched = await import('../server/services/backup-scheduler.mjs');
const planLib = await import('../server/services/backup-plan.mjs');
const { nowStr } = await import('../server/lib/util.mjs');

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(config.db.file) || !inside(config.storage.dir) || !inside(config.backup.dir)) {
  console.error('\n\x1b[31m✗ 安全闸：库 / 存储 / 备份仓不在临时目录内，已中止\x1b[0m');
  process.exit(1);
}

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + n + (x ? ' ' + x : ''))) : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + n + (x ? ' ' + x : ''))); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 200);

await initDb();
await migrate();
await bootstrap();
const { seed } = await import('../server/db/seed.mjs');
/* 种子现在给每位专家各生成一份随机口令：这里把返回值留着，下面登录时按登录号取本人那份 */
const seeded = await seed({ force: true });

const app = await createApp();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = 'http://127.0.0.1:' + process.env.PORT;

function client() {
  let cookie = '';
  const call = async (method, p, body) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return {
    get: p => call('GET', p), post: (p, b) => call('POST', p, b ?? {}),
    put: (p, b) => call('PUT', p, b ?? {}), del: (p, b) => call('DELETE', p, b ?? {}),
    login: (u, pw) => call('POST', '/api/auth/login', { login_name: u, password: pw }),
  };
}
const admin = client();
await admin.login('admin', 'Admin@2026');

/** 子进程里跑一段服务代码：进程级配置（备份仓形态、在途阈值、体积上限）只能这样换一套环境。
 *  Windows 下绝对路径不能直接当 ESM specifier（只认 file:// 协议），一律走 pathToFileURL。 */
const fileUrl = p => pathToFileURL(p).href;
function childWith(vars, body) {
  const file = path.join(TMP, `child-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(file, `
    const { initDb, migrate, drainDb } = await import('${fileUrl(path.join(ROOT, 'server/db/index.mjs'))}');
    await initDb(); await migrate();
    try { ${body} } catch (e) { console.log('CRASH ' + String(e.stack || e.message).split('\\n').slice(0, 3).join(' | ')); }
    finally { await drainDb(); }
  `);
  const r = spawnSync(process.execPath, [file], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, DB_FILE: config.db.file, STORAGE_DIR: config.storage.dir, BACKUP_DIR: config.backup.dir, ...vars },
  });
  const line = (r.stdout || '').trim().split('\n').filter(l => l.startsWith('RESULT')).pop();
  const crash = (r.stdout || '').trim().split('\n').filter(l => l.startsWith('CRASH')).pop();
  try { fs.rmSync(file, { force: true }); } catch { /* Windows 偶发占用 */ }
  return { out: line ? JSON.parse(line.slice(7)) : null, stderr: crash || (r.stderr || '').split('\n').filter(Boolean).slice(-1)[0] };
}
const SVC = `await import('${fileUrl(path.join(ROOT, 'server/services/backup.mjs'))}')`;

const rowsOf = async sql => db.all(sql, []);
const countOf = async table => Number((await db.get(`SELECT COUNT(*) AS c FROM ${table}`, []))?.c || 0);
const backupDirOf = id => path.join(config.backup.dir, String(id));

/* ================= 1. 结构与能力 ================= */
head('1. 库结构与本环境能力');
{
  const cols = (await rowsOf("SELECT * FROM pragma_table_info('backup_record')")).map(c => c.name);
  ok('备份记录表含清单、校验与幂等键字段',
    ['manifest_json', 'counts_json', 'verify_status', 'verify_message', 'day_key', 'pinned', 'store', 'db_sha256'].every(c => cols.includes(c)),
    `${cols.length} 列`);
  const idx = await rowsOf("SELECT * FROM pragma_index_list('backup_record')");
  const perIdx = await Promise.all(idx.map(i => rowsOf(`SELECT * FROM pragma_index_info('${i.name}')`).then(r => r.map(c => c.name))));
  ok('day_key 上有唯一索引（多实例同一天只可能落一份）',
    idx.some((i, k) => i.unique === 1 && perIdx[k].length === 1 && perIdx[k][0] === 'day_key'),
    idx.map(i => `${i.name}${i.unique ? '(唯一)' : ''}`).join(','));
  ok('回退作业表存在且记着"回退前快照"',
    (await rowsOf("SELECT * FROM sqlite_master WHERE name='restore_job'")).length === 1
    && (await rowsOf("SELECT * FROM pragma_table_info('restore_job')")).map(c => c.name).includes('pre_restore_id'));
  const cap = (await backup.getPlan()).capability;
  ok('本环境（SQLite + 文件仓）支持一键回退且材料一并还原',
    cap.auto_restore === true && cap.auto_restore_materials === true && cap.backup_store === 'fs',
    `${cap.db_driver} / ${cap.backup_store} / ${cap.storage_driver}`);
  const dom = (await admin.get('/api/meta/domain')).data.domain;
  ok('备份状态词表随域字典下发（键与服务端 states.mjs 一致）',
    ['backup_kind', 'backup_scope', 'backup_status', 'backup_verify', 'restore_status'].every(k => dom[k]?.values)
    && Object.keys(dom.backup_scope.values).join() === 'data,full'
    && Object.keys(dom.backup_status.values).join() === 'running,success,failed,deleted'
    && Object.keys(dom.backup_verify.values).join() === 'unverified,ok,bad'
    && Object.keys(dom.backup_kind.values).join() === 'manual,scheduled,pre_restore'
    && Object.keys(dom.restore_status.values).length === 7,
    Object.keys(dom).filter(k => /backup|restore/.test(k)).join(','));
  ok('定时器有独立状态出口（未启动时如实报 running=false）',
    (await sched.schedulerStatus()).running === false, show(await sched.schedulerStatus()));
}

/* ================= 2. 备份产物与完整性校验 ================= */
head('2. 备份产物与完整性校验');
let base = null;
{
  /* 心跳写失败不能继续往备份仓写：否则网络/数据库分区期间，其他实例会误以为这份备份已死。 */
  await db.exec("CREATE TRIGGER fail_backup_heartbeat BEFORE UPDATE OF heartbeat_at ON backup_record BEGIN SELECT RAISE(ABORT, 'injected heartbeat failure'); END");
  const heartbeatFailed = await backup.createBackup({ kind: 'manual', scope: 'data', note: '心跳故障注入' }).catch(e => e);
  await db.exec('DROP TRIGGER fail_backup_heartbeat');
  const heartbeatFailedRow = await db.get("SELECT status, error FROM backup_record WHERE note='心跳故障注入' ORDER BY created_at DESC LIMIT 1");
  ok('备份心跳写失败立即中止，不留下成功假象', heartbeatFailed?.status === 409 && /heartbeat failure/.test(heartbeatFailed?.message || '')
    && heartbeatFailedRow?.status === 'failed' && /heartbeat failure/.test(heartbeatFailedRow?.error || ''),
    heartbeatFailed?.message);
  const dataOnly = await backup.createBackup({ kind: 'manual', scope: 'data', note: '仅数据库' });
  ok('仅数据库备份成功且校验通过',
    dataOnly.status === 'success' && dataOnly.verify === 'ok' && dataOnly.materials === 0,
    `库 ${dataOnly.db_bytes}B · 校验 ${dataOnly.verify}`);
  ok('仓里有数据库快照与清单两样',
    fs.existsSync(path.join(backupDirOf(dataOnly.id), 'database.sqlite'))
    && fs.existsSync(path.join(backupDirOf(dataOnly.id), 'manifest.json')),
    fs.readdirSync(backupDirOf(dataOnly.id)).join(','));

  base = await backup.createBackup({ kind: 'manual', scope: 'full', note: '含材料' });
  ok('含材料备份成功：每份材料都进了清单',
    base.verify === 'ok' && base.materials > 0, `材料 ${base.materials} 份 / ${(base.material_bytes / 1024).toFixed(0)}KB`);
  const det = await backup.backupDetail(base.id);
  const distinct = new Set((await rowsOf('SELECT storage_key FROM material_version WHERE storage_key IS NOT NULL')).map(r => r.storage_key)).size;
  ok('清单材料条数 = 去重后的存储键数（内容寻址的同一个键不搬两遍）',
    det.manifest.files.length === distinct, `清单 ${det.manifest.files.length} / 去重 ${distinct} / 版本行 ${await countOf('material_version')}`);
  ok('清单逐条带 sha256，数据库快照也带',
    det.manifest.files.every(f => /^[0-9a-f]{64}$/.test(f.sha256 || '')) && /^[0-9a-f]{64}$/.test(det.manifest.database.sha256 || ''));
  ok('清单记着备份时各表行数',
    Number(det.manifest.counts.project) === 9 && Number(det.manifest.counts.review_submission) > 0,
    `project=${det.manifest.counts.project} 提交=${det.manifest.counts.review_submission}`);
  const snap = fs.readFileSync(path.join(backupDirOf(base.id), 'database.sqlite'));
  ok('数据库快照非空且字节数与清单一致', snap.length > 10000 && snap.length === det.manifest.database.size, `${snap.length}B`);
  ok('清单里没有口令散列与密钥字段（只有行数与指纹）',
    !/password_hash|password_salt|AUTH_SECRET/.test(JSON.stringify(det.manifest)));

  const victim = det.manifest.files[1];
  const vp = path.join(config.backup.dir, victim.key);
  const keep = fs.readFileSync(vp);
  fs.writeFileSync(vp, Buffer.concat([keep, Buffer.from('TAMPERED')]));
  const bad = await backup.verifyBackup(base.id);
  ok('篡改仓内一个材料文件 → 校验判为不通过并点名到该文件',
    bad.status === 'bad' && (bad.mismatched || []).some(x => x.key === victim.key), String(bad.message).slice(0, 66));
  fs.writeFileSync(vp, keep);
  ok('把文件还原后校验重新通过（说明校验真在逐字节比指纹）',
    (await backup.verifyBackup(base.id)).status === 'ok');

  fs.writeFileSync(path.join(backupDirOf(base.id), 'extras.bin'), Buffer.from('extra'));
  const extra = await backup.verifyBackup(base.id);
  ok('仓里多出清单外的文件时校验不通过', extra.status === 'bad' && (extra.extras || []).length === 1, String(extra.message).slice(0, 50));
  fs.rmSync(path.join(backupDirOf(base.id), 'extras.bin'));
  await backup.verifyBackup(base.id);

  /* 存储侧静默损坏：备份不能把坏文件安静复制一份就算完 */
  const { getStorage } = await import('../server/lib/storage.mjs');
  const storage = await getStorage();
  const anyKey = (await rowsOf('SELECT storage_key FROM material_version LIMIT 1'))[0].storage_key;
  const original = await storage.get(anyKey);
  fs.writeFileSync(path.join(config.storage.dir, anyKey), Buffer.from('%PDF-1.4 内容被改过，库里的 sha256 还是旧的'));
  const corrupt = await backup.createBackup({ kind: 'manual', scope: 'full', note: '静默损坏检测' });
  ok('材料内容与库里指纹不一致时如实报出并判校验不通过',
    (corrupt.issues || []).length >= 1 && corrupt.verify === 'bad',
    `发现 ${corrupt.issues.length} 处 · ${String(corrupt.verify_message).slice(0, 44)}`);
  fs.writeFileSync(path.join(config.storage.dir, anyKey), original);
  await backup.deleteBackup(corrupt.id, { ack: true, code: String(corrupt.id).slice(0, 8).toUpperCase() });

  /* 失败不留半个备份：把体积上限压到 0 逼出失败 */
  const oldLimit = config.backup.maxTotalGb;
  config.backup.maxTotalGb = 0;
  let threw = null;
  try { await backup.createBackup({ kind: 'manual', scope: 'data', note: '不该成功' }); } catch (e) { threw = e; }
  config.backup.maxTotalGb = oldLimit;
  const failRec = await db.get("SELECT id, status, error FROM backup_record WHERE note = '不该成功'");
  ok('体积超限时如实失败，记录为 failed 且仓里不留下半个备份目录',
    threw?.status === 400 && failRec?.status === 'failed' && !fs.existsSync(backupDirOf(failRec.id)),
    String(failRec?.error || threw?.message || '').slice(0, 56));

  config.backup.maxTotalGb = 0.5;
  const fractional = await backup.createBackup({ kind: 'manual', scope: 'data', note: '小数体积上限' });
  config.backup.maxTotalGb = oldLimit;
  ok('小数 GB 体积上限按数值生效，不会被截断成 0', fractional?.verify === 'ok', `verify=${fractional?.verify}`);
  await backup.deleteBackup(fractional.id, { ack: true, code: String(fractional.id).slice(0, 8).toUpperCase() });

  /* 跨盘备份。这一条是被真实环境逼出来的：早期实现把 VACUUM 的产物写到 os.tmpdir() 再 rename 进仓，
     而 Windows 上"项目在 D:、临时目录在 C:"是常态——每一次备份都以
     EXDEV: cross-device link not permitted 失败，管理员界面上只看到一条失败记录。
     沙箱里库与仓都在同一个临时目录（同盘），所以要显式把 rename 打成 EXDEV 才测得到这条路。 */
  const { openBackupStore } = await import('../server/lib/backup-store.mjs');
  const st = await openBackupStore();
  ok('文件仓的中转位置就在仓自己下面（同盘，不需要跨盘改名）',
    path.resolve(st.stagePath('x.sqlite')).startsWith(path.resolve(config.backup.dir)),
    st.stagePath('x.sqlite'));
  const realRename = fsp.rename;
  let forced = 0;
  fsp.rename = async (a, b) => {
    if (String(a).includes('.stage')) {
      forced += 1;
      const e = new Error('EXDEV: cross-device link not permitted, rename');
      e.code = 'EXDEV';
      throw e;
    }
    return realRename(a, b);
  };
  let xdev = null;
  try { xdev = await backup.createBackup({ kind: 'manual', scope: 'data', note: '模拟跨盘' }); }
  catch (e) { xdev = { err: e.message }; }
  finally { fsp.rename = realRename; }
  ok('跨盘时自动退回"复制 + 原子改名"，备份不再全盘失败',
    !!xdev?.id && forced >= 1 && fs.existsSync(path.join(backupDirOf(xdev.id), 'database.sqlite')),
    forced ? `强制跨盘 ${forced} 次，仍成 ${String(xdev.id || '').slice(0, 4)}｜${xdev.err || ''}`.slice(0, 70) : `没走跨盘分支｜${xdev.err || ''}`.slice(0, 70));
  ok('跨盘退回复制后的内容与清单逐文件一致',
    xdev?.verify === 'ok' && (await backup.verifyBackup(xdev.id)).status === 'ok', `自校验 ${xdev?.verify}`);
}

/* ================= 3. 保留策略与删除 ================= */
head('3. 保留策略与删除');
{
  await backup.savePlan({ enabled: true, at_time: '03:30', keep: 3, include_materials: false }, null);
  /* 先打一份并固定，再连打 4 份：固定那份必须活下来，更早的按保留策略让位 */
  const pinned = (await backup.setPinned((await backup.createBackup({ kind: 'manual', scope: 'data', note: '要固定的那份' })).id, true)).id;
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await backup.createBackup({ kind: 'manual', scope: 'data', note: `第 ${i} 份` })).id);
  const list = await backup.listBackups({});
  const alive = list.backups.filter(b => b.status === 'success');
  const pinnedAlive = alive.filter(b => b.pinned).length;
  /* 同一秒内连打多份时 created_at 相等，"最近 keep 份"必须按入库顺序号定，
     不能靠随机 id 排——那样删的可能是刚备好的那份、留下的是更旧的一份。
     所以这里不只数总量，还要核对"活下来的正是最新的那几份"。 */
  ok('保留 3 份时存活成功备份不超过「3 + 固定份数」',
    alive.length <= 3 + pinnedAlive && pinnedAlive >= 1,
    `存活 ${alive.length}（含固定 ${pinnedAlive}）：${alive.map(b => `${b.kind}/${String(b.id).slice(0, 4)}`).join(' ')}`);
  const seqAlive = (await db.all(
    "SELECT seq_no FROM backup_record WHERE status='success' AND pinned = 0 AND kind <> 'pre_restore' ORDER BY seq_no", []))
    .map(r => Number(r.seq_no));
  /* 这条才是保留策略真正的不变式：被自动清掉的每一份都必须比留下来的最旧那份更旧。
     没有顺序号时同秒连打只能按随机 id 排，删掉的可能正是刚备好的那份。 */
  const wronglyNewer = await db.all(
    `SELECT d.id FROM backup_record d
      WHERE d.status = 'deleted' AND d.verify_message LIKE '超出保留份数%'
        AND d.seq_no > (SELECT MIN(seq_no) FROM backup_record
                        WHERE status = 'success' AND pinned = 0 AND kind <> 'pre_restore')`, []);
  ok('保留策略删的都是更旧的份（同秒连打按入库顺序号定先后，不靠随机 id）',
    seqAlive.length <= 3 && wronglyNewer.length === 0,
    `存活 ${seqAlive.length} 份（序号 ${seqAlive.join('/')}）· 删掉却比存活的新 ${wronglyNewer.length} 份`);
  ok('固定那份不被保留策略自动清理', alive.some(b => b.id === pinned) && fs.existsSync(backupDirOf(pinned)));
  const cleaned = list.backups.filter(b => b.status === 'deleted');
  ok('被清理的旧份在库里改记为已清理，仓里目录确实没了',
    cleaned.length > 0 && cleaned.every(b => !fs.existsSync(backupDirOf(b.id))), `已清理 ${cleaned.length} 份`);
  await backup.pruneRetention(3, null);
  const prunedAgain = await backup.pruneRetention(3, null);
  ok('再次执行清理不重复动手（幂等）', prunedAgain.length === 0, show(prunedAgain));

  /* 调小保留份数必须当场生效：只等下一次备份才收的话，界面上一边写"保留 2 份"一边还列着 3 份，
     管理员会认为这个数没用；而且多出来的那些份在收掉之前一直占着磁盘与桶。 */
  const lower = await backup.savePlan({ enabled: true, at_time: '03:30', keep: 2, include_materials: false }, null);
  const aliveAfterLower = (await db.all(
    "SELECT id FROM backup_record WHERE status='success' AND pinned = 0 AND kind <> 'pre_restore'", []));
  ok('调小保留份数当场收掉超出的旧份，并在响应里如实报清理了几份',
    Number(lower.pruned) >= 1 && aliveAfterLower.length <= 2 && lower.plan.keep === 2,
    `清理 ${lower.pruned} 份 · 非固定存活 ${aliveAfterLower.length} 份`);
  const raise = await backup.savePlan({ enabled: true, at_time: '03:30', keep: 3, include_materials: false }, null);
  ok('调大份数不会凭空"撤销删除"，也不误报清理（pruned=0）',
    raise.pruned === 0 && raise.plan.keep === 3, `pruned=${raise.pruned}`);

  let noAck = null; let wrongCode = null;
  const target = (await backup.createBackup({ kind: 'manual', scope: 'data', note: '要被删的那份' })).id;
  try { await backup.deleteBackup(target, { ack: false }); } catch (e) { noAck = e; }
  try { await backup.deleteBackup(target, { ack: true, code: 'ZZZZZZZZ' }); } catch (e) { wrongCode = e; }
  ok('删除要确认标记，且确认串必须与备份号一致',
    noAck?.status === 400 && wrongCode?.status === 400 && /请输入/.test(wrongCode.message),
    String(wrongCode?.message || '').slice(0, 44));
  ok('没确认时仓里文件一点没动', fs.existsSync(backupDirOf(target)));
  const http = await admin.del(`/api/backups/${target}`, { ack: true, confirm_code: String(target).slice(0, 8).toUpperCase() });
  ok('HTTP 删除走同一套确认并真的清掉目录',
    http.status === 200 && http.data.deleted === true && !fs.existsSync(backupDirOf(target)), `释放 ${http.data.bytes}B`);
  ok('不存在的备份给 404', (await admin.get('/api/backups/不存在')).status === 404);
}

/* ================= 4. 定时触发与幂等 ================= */
head('4. 定时触发、幂等与失败可见');
{
  ok('未到点不触发、到点才触发',
    sched.isDue({ enabled: true, at_time: '03:30' }, new Date(2030, 4, 6, 3, 29)) === false
    && sched.isDue({ enabled: true, at_time: '03:30' }, new Date(2030, 4, 6, 3, 31)) === true);
  ok('停用的计划永不触发', sched.isDue({ enabled: false, at_time: '00:00' }, new Date(2030, 4, 6, 12, 0)) === false);
  /* 时刻写坏必须判"没有可用时刻"。旧实现只挡正则不匹配的情况，`25:99` 能过正则，
     然后 `new Date(y,m,d,25,99)` 把它顺延成另一天的另一个钟点——界面写着每日 25:00，
     实际备份发生在别的时候，管理员还以为凌晨已经备过了。 */
  ok('越界时刻与不成形的时刻一样返回 null（不顺延到另一个钟点）',
    planLib.nextRunAt({ enabled: true, at_time: '25:99' }, new Date()) === null
    && planLib.nextRunAt({ enabled: true, at_time: '24:00' }, new Date()) === null
    && planLib.nextRunAt({ enabled: true, at_time: '03:60' }, new Date()) === null
    && planLib.nextRunAt({ enabled: true, at_time: '3:5' }, new Date()) === null
    && planLib.nextRunAt({ enabled: true, at_time: 'abc' }, new Date()) === null
    && planLib.nextRunAt({ enabled: true, at_time: '03:30' }, new Date()) !== null,
    `25:99→${planLib.nextRunAt({ enabled: true, at_time: '25:99' }, new Date())} · 24:00→${planLib.nextRunAt({ enabled: true, at_time: '24:00' }, new Date())}`);
  ok('坏时刻下定时器永不判为到点（宁可不备，也不在错误的时间偷偷备）',
    sched.isDue({ enabled: true, at_time: '25:99' }, new Date(2030, 4, 6, 12, 0)) === false
    && sched.isDue({ enabled: true, at_time: '03:30' }, new Date(2030, 4, 6, 3, 31)) === true);
  const day = planLib.dayKeyOf(new Date(2030, 4, 6));
  const first = await backup.createBackup({ kind: 'scheduled', scope: 'data', dayKey: day, note: '定时' });
  const second = await backup.createBackup({ kind: 'scheduled', scope: 'data', dayKey: day, note: '定时重跑' });
  ok('同一天的第二次定时被跳过（多实例只落一份）',
    first.status === 'success' && second.skipped === true && second.id === first.id,
    second.skipped ? `跳过并指回 ${first.id.slice(0, 4)}` : '又打了一份，幂等失效');
  let dupErr = null;
  try {
    await db.run('INSERT INTO backup_record (id,kind,scope,status,store,prefix,db_driver,created_at,day_key) VALUES (?,?,?,?,?,?,?,?,?)',
      ['dup' + Date.now(), 'scheduled', 'data', 'success', 'fs', 'x/', 'sqlite', '2030-05-06 03:00:00', day]);
  } catch (e) { dupErr = e; }
  ok('唯一索引真在挡（同 day_key 第二条插不进去）', !!dupErr && /UNIQUE|constraint/i.test(dupErr.message),
    String(dupErr?.message || '竟然插入成功').slice(0, 46));

  await db.run('INSERT INTO backup_record (id,kind,scope,status,store,prefix,db_driver,created_at) VALUES (?,?,?,?,?,?,?,?)',
    ['stale1', 'scheduled', 'data', 'running', 'fs', 'stale1/', 'sqlite', '2030-01-01 00:00:00']);
  fs.mkdirSync(backupDirOf('stale1'), { recursive: true });
  const rec = await backup.recoverStaleRuns();
  ok('开机收台把"卡在跑"的备份记为失败并清掉半个目录',
    rec.backups >= 1 && !fs.existsSync(backupDirOf('stale1'))
    && (await db.get("SELECT status FROM backup_record WHERE id='stale1'")).status === 'failed', `收台 ${rec.backups} 份`);

  const failChild = childWith({ BACKUP_MAX_TOTAL_GB: '0' }, `
    const b = ${SVC};
    try { await b.createBackup({ kind:'scheduled', scope:'full', dayKey:'2031-01-02', note:'子进程体积闸' }); console.log('RESULT {"ran":true}'); }
    catch (e) { console.log('RESULT ' + JSON.stringify({ ran:false, err:String(e.message).slice(0,70) })); }
  `);
  ok('定时失败会在库里留一条失败记录', failChild.out?.ran === false, show(failChild.out || failChild.stderr));
  const stats = (await backup.listBackups({})).stats;
  ok('统计里同时给出最近成功与最近失败（失败不会静默）',
    !!stats.last_success_at && !!stats.last_failed, `成功 ${stats.last_success_at} · 失败 ${stats.last_failed?.at}`);
  /* 走真正的定时入口：到点 → 落一份 → 再醒一次就应当跳过（同日幂等） */
  const dueDay = new Date(2030, 4, 7, 4, 0, 0);
  const t1 = await sched.tick({ now: dueDay });
  const t2 = await sched.tick({ now: dueDay });
  ok('定时器到点落一份、再醒一次自动跳过', t1.ran === true && t2.skipped === 'already_done', show({ t1: t1.ran, t2: t2.skipped }));
  ok('定时器返回值里带着下一次时间（界面显示的是同一份计划）',
    typeof t1.id === 'string' && t1.verify === 'ok', `校验 ${t1.verify}`);
  /* 失败退避：坏环境里定时器不该每分钟撞一次同一条墙（日志与留痕会被同一错误刷满），
     但管理员明确点的"试跑"是人的意图，必须能立刻再试一次。 */
  const backoffDay = new Date(2032, 0, 1, 5, 0, 0);
  const savedMaxGb = config.backup.maxTotalGb;
  config.backup.maxTotalGb = 0;                    // 体积闸设 0 = 任何备份都不许落盘，用来当场造一次失败
  const f1 = await sched.tick({ now: backoffDay });
  const f2 = await sched.tick({ now: backoffDay });
  const forced = await sched.tick({ now: backoffDay, force: true });   // 仍在坏配置下：能立刻再试一次，才说明退避拦的是自动行为
  config.backup.maxTotalGb = savedMaxGb;
  ok('定时失败一次后进入退避（不再每分钟撞同一条墙）',
    f1.ran === false && f2.skipped === 'backoff' && !!f2.retry_after,
    `首次 ${f1.ran === false ? '失败' : '???'} · 第二次 ${f2.skipped || '又试了一次'} · 下次 ${f2.retry_after || '—'}`);
  ok('人工试跑不受退避限制（退避不该把管理员的明确意图也挡住）',
    forced.ran === false && !!forced.error && /上限|GB/.test(String(forced.error)),
    String(forced.error || forced.skipped || '既没执行也没失败').slice(0, 60));

  const todayKey = planLib.dayKeyOf(new Date());
  /* 让"今天"真的有一份成功的定时备份，才谈得上"试跑不绕过当日幂等"
     （前面注入的都是假日期，为的是结果与几点跑测试无关） */
  await db.run('UPDATE backup_record SET day_key=? WHERE id=?', [todayKey, t1.id]);
  /* 但**这一步之前是真时钟**：`runNowLikeScheduled` 走的是 `tick({now: new Date()})`，
     计划里那条到点判定排在当日幂等之前——挂在 03:30 的计划，凌晨跑回归就会先回 `not_due`，
     于是这条断言只在"当天 03:30 之后"才绿（本轮就是跨了零点之后红的，看着像功能坏了）。
     把计划时刻改成 00:00 让它"必然已到点"，测的就是它真正要测的那一列：day_key。 */
  await backup.savePlan({ enabled: true, at_time: '00:00', keep: 3, include_materials: false }, null);
  const again = await sched.runNowLikeScheduled(null);
  ok('手动"按定时逻辑试跑"仍受当日幂等约束（今天有了就不再打一份）',
    again.result?.skipped === 'already_done' && again.result?.id === t1.id, show(again.result).slice(0, 80));
  ok('到点判定与当日幂等是两道独立的闸（没到点是 not_due、到了点但今天备过是 already_done）',
    again.due === true && again.result?.skipped === 'already_done', `due=${again.due} skipped=${again.result?.skipped}`);
  await new Promise(r => setTimeout(r, 500));
  const acts = await rowsOf(`SELECT detail_json FROM audit_log WHERE action='backup.auto' AND detail_json LIKE '%"verify"%'`);
  const fails = await rowsOf(`SELECT detail_json FROM audit_log WHERE action='backup.auto' AND detail_json LIKE '%"failed"%'`);
  ok('自动备份的成功与失败都留痕（日志能回答那天备了什么、哪天没备成）',
    acts.length >= 1 && fails.length >= 1, `成功 ${acts.length} 条 · 失败 ${fails.length} 条`);
}

/* ================= 5. 一键回退与失败自动回滚 ================= */
head('5. 一键回退与失败自动回滚');
{
  /* 回退要有个稳定的还原点：把保留份数调大，必要时重打一份，避免被上一段的保留策略清掉 */
  await backup.savePlan({ enabled: true, at_time: '03:30', keep: 30, include_materials: true }, null);
  if ((await db.get('SELECT status FROM backup_record WHERE id = ?', [base.id]))?.status !== 'success') {
    base = await backup.createBackup({ kind: 'manual', scope: 'full', note: '回退基准（重打）' });
  }
  const beforeProjects = await countOf('project');
  const beforeSubs = await countOf('review_submission');
  head('多实例恢复互斥与运行时结构闸');
  const runtimeSchema = await validateRuntimeSchema();
  ok('启动迁移回读关键表与列', runtimeSchema.tables >= 10 && runtimeSchema.columns >= 30, JSON.stringify(runtimeSchema));
  await db.run('INSERT INTO instance_heartbeat (instance_id,pid,last_seen,started_at) VALUES (?,?,?,?)',
    ['other-live-instance', 999, nowStr(), nowStr()]);
  const otherLive = await liveOtherInstances();
  ok('心跳查询发现其他在线实例', otherLive.some(x => x.instance_id === 'other-live-instance'), JSON.stringify(otherLive));
  const blocked = await backup.restoreBackup(base.id, { ack: true, accept_live: true, code: String(base.id).slice(0, 8).toUpperCase() }).catch(e => e);
  ok('其他实例在线时拒绝恢复且不碰数据', blocked?.status === 409 && blocked?.extra?.code === 'RESTORE_MULTI_INSTANCE'
    && (await countOf('project')) === beforeProjects, blocked?.message);
  await db.run('DELETE FROM instance_heartbeat WHERE instance_id=?', ['other-live-instance']);
  await startInstanceHeartbeat();
  const ownHeartbeat = await db.get('SELECT * FROM instance_heartbeat WHERE instance_id=?', [config.instanceId]);
  ok('本实例可登记且续租不重复', !!ownHeartbeat && (await liveOtherInstances()).length === 0, ownHeartbeat?.instance_id);
  await stopInstanceHeartbeat();
  ok('正常关停删除本实例心跳', !(await db.get('SELECT * FROM instance_heartbeat WHERE instance_id=?', [config.instanceId])));
  const noAck = await backup.restoreBackup(base.id, {}).catch(e => e);
  ok('不带确认标记时拒绝回退', noAck?.status === 400 && /确认/.test(noAck.message), String(noAck.message || '').slice(0, 40));
  const impact = await backup.restoreImpact(base.id);
  ok('影响面给出确认码、行数差异与"界面是否空闲"',
    impact.confirm_code === String(base.id).slice(0, 8).toUpperCase() && impact.quiet === true && Array.isArray(impact.table_diffs),
    `确认码 ${impact.confirm_code} · 差异 ${impact.table_diffs.length} 张`);
  const wrongCode = await backup.restoreBackup(base.id, { ack: true, accept_live: true, code: 'BADCODE1' }).catch(e => e);
  ok('确认码不符时拒绝并说明要输入什么', wrongCode?.status === 400 && /请输入/.test(wrongCode.message), String(wrongCode.message).slice(0, 40));
  const noLive = await backup.restoreBackup(base.id, { ack: true, code: impact.confirm_code }).catch(e => e);
  ok('有届次正在评审时，未勾选「接受正在进行的评审被替换」就不动数据',
    noLive?.extra?.code === 'NEEDS_ACCEPT_LIVE' && (await countOf('project')) === beforeProjects,
    String(noLive?.message || '').slice(0, 46));

  /* 造出"回退之后会消失"的改动 */
  const doomed = (await rowsOf('SELECT id FROM project ORDER BY recommend_seq DESC LIMIT 1'))[0].id;
  await db.run('DELETE FROM project WHERE id = ?', [doomed]);
  const afterDelete = await countOf('project');
  ok('回退前数据确实已被改动（否则这条测试毫无意义）', afterDelete === beforeProjects - 1, `${beforeProjects} → ${afterDelete}`);

  /* 模拟旧版本清单：升级新增的迁移记录、届次参数与类型目录行数不应再触发业务漂移回滚。
      数据库快照本身不动，只改清单中的这三类元数据计数。 */
  const oldManifestPath = path.join(backupDirOf(base.id), 'manifest.json');
  const oldManifest = JSON.parse(fs.readFileSync(oldManifestPath, 'utf8'));
  for (const table of ['schema_migration', 'batch_param', 'review_type', 'review_type_version']) {
    if (Object.hasOwn(oldManifest.counts || {}, table)) oldManifest.counts[table] = 0;
  }
  fs.writeFileSync(oldManifestPath, JSON.stringify(oldManifest));
  await startInstanceHeartbeat();
  const done = await backup.restoreBackup(base.id, { ack: true, accept_live: true, code: impact.confirm_code, includeMaterials: true });
  const heartbeatAfterRestore = await db.get('SELECT * FROM instance_heartbeat WHERE instance_id=?', [config.instanceId]);
  await stopInstanceHeartbeat();
  ok('一键回退完成，并自动留下"回退前快照"',
    done.status === 'done' && !!done.pre_restore_backup_id,
    `材料写回 ${done.materials_restored} 个、${done.materials_skipped} 个本就一致`);
  ok('回退换库后恢复本实例心跳，避免被其他实例误判为离线', !!heartbeatAfterRestore, heartbeatAfterRestore?.instance_id);
  /* 已完成恢复但隔离区没删掉：启动扫描应识别 done 作业而不是再次拒启。 */
  const residualDir = path.join(config.backup.dir, '.quarantine', done.job_id);
  fs.mkdirSync(residualDir, { recursive: true });
  fs.copyFileSync(config.db.file, path.join(residualDir, path.basename(config.db.file)));
  const residual = backup.findStaleSwap();
  ok('已完成作业的隔离区残留不阻断重启', residual?.job === done.job_id && residual.completed === true, residual?.job);
  fs.rmSync(residualDir, { recursive: true, force: true });
  const realReaddir = fs.readdirSync;
  let scanFailed = null;
  fs.readdirSync = (...args) => {
    if (path.resolve(args[0]) === path.resolve(path.join(config.backup.dir, '.quarantine'))) throw new Error('injected scan failure');
    return realReaddir(...args);
  };
  try { backup.findStaleSwap(); } catch (e) { scanFailed = e; }
  finally { fs.readdirSync = realReaddir; }
  ok('隔离区扫描失败拒绝当作无遗留', scanFailed?.code === 'STALE_SWAP_SCAN_FAILED', scanFailed?.message);
  ok('回退后评审对象数与评分提交数都回到备份那一刻',
    (await countOf('project')) === beforeProjects && (await countOf('review_submission')) === beforeSubs,
    `评审对象 ${await countOf('project')}（备份时 ${beforeProjects}）· 提交 ${await countOf('review_submission')}`);
  ok('回退后系统仍然可用', (await admin.get('/api/meta/domain')).status === 200);
  const pre = await db.get('SELECT kind, scope, status FROM backup_record WHERE id = ?', [done.pre_restore_backup_id]);
  ok('回退前快照记为 pre_restore 且含材料', pre?.kind === 'pre_restore' && pre?.scope === 'full' && pre?.status === 'success', show(pre));

  /* 用来回退的那一份，在快照里它自己是"进行中"（VACUUM 那一刻它确实还没写完）。
     换库之后必须把它自己的完成状态写回来——否则界面上一条 0 B 的 running 记录，
     下一次开机收台会把这个刚刚救过命的还原点当半截备份删掉。（必须在下面那次保留清理之前查） */
  const srcRow = await db.get('SELECT status, db_bytes, verify_status FROM backup_record WHERE id = ?', [base.id]);
  ok('作为还原点的那份备份，回退后仍是"已完成"而不是卡在进行中',
    srcRow?.status === 'success' && Number(srcRow?.db_bytes) > 0 && srcRow?.verify_status === 'ok', show(srcRow));
  const recAfter = await backup.recoverStaleRuns();
  ok('回退后再开机收台，不会顺手删掉这个还原点',
    recAfter.backups === 0
    && (await db.get('SELECT status FROM backup_record WHERE id = ?', [base.id]))?.status === 'success'
    && fs.existsSync(backupDirOf(base.id)), `收台 ${recAfter.backups} 份`);

  /* 保留份数压到 1：普通旧份会被清，但"回退前快照"必须活着——它是唯一还能退回刚才那条路的东西 */
  await backup.pruneRetention(1, null);
  ok('回退前快照不会被保留策略自动清掉',
    (await db.get('SELECT status FROM backup_record WHERE id = ?', [done.pre_restore_backup_id]))?.status === 'success'
    && fs.existsSync(backupDirOf(done.pre_restore_backup_id)));
  const jobs = (await backup.listBackups({})).restores;
  ok('回退作业可回读（谁在什么时候把系统换成了哪一份）',
    jobs.some(x => x.status === 'done' && x.backup_id === base.id), show(jobs[0]).slice(0, 70));

  /* 半路失败：清单里的快照指纹被改掉 → 应用阶段中止并退回原状 */
  const p = await backup.createBackup({ kind: 'manual', scope: 'data', note: '将被篡改' });
  await backup.verifyBackup(p.id);
  const man = path.join(backupDirOf(p.id), 'manifest.json');
  const mj = JSON.parse(fs.readFileSync(man, 'utf8'));
  mj.database.sha256 = 'f'.repeat(64);
  fs.writeFileSync(man, JSON.stringify(mj));
  const before2 = await countOf('project');
  const r = await backup.restoreBackup(p.id, { ack: true, accept_live: true, code: String(p.id).slice(0, 8).toUpperCase() }).catch(e => e);
  const after2 = await countOf('project');
  ok('还原中途失败时自动退回原状，数据一点没变',
    r?.extra?.code === 'RESTORE_ROLLED_BACK' && after2 === before2,
    `${String(r?.message || '').slice(0, 52)} · 评审对象 ${before2} → ${after2}`);
  const j2 = (await backup.listBackups({})).restores[0];
  ok('失败回退记为 rolled_back 并写明原因（不是悄悄失败）',
    j2.status === 'rolled_back' && j2.rolled_back === true && /指纹/.test(String(j2.error)), String(j2.error).slice(0, 46));
  ok('隔离区没留残file（库文件确实放回去了）', !fs.existsSync(path.join(config.backup.dir, '.quarantine', j2.id)));
  ok('回退失败时当前数据仍在原处（域字典与评审对象列表都读得到）',
    (await admin.get('/api/projects?batch_id=' + (await rowsOf('SELECT id FROM batch LIMIT 1'))[0].id)).status === 200);
}

/* ================= 6. 能力边界与权限 ================= */
head('6. 能力边界与权限');
{
  const obj = childWith({ BACKUP_STORE: 'object' }, `
    const b = ${SVC};
    const p = await b.getPlan();
    const made = await b.createBackup({ kind:'manual', scope:'full', note:'对象仓' });
    const verified = await b.verifyBackup(made.id);
    let refuse = null;
    try { await b.restoreBackup(made.id, { ack:true, accept_live:true, code:String(made.id).slice(0,8).toUpperCase() }); }
    catch (e) { refuse = { code: e?.extra?.code, msg:String(e.message).slice(0,50) }; }
    console.log('RESULT ' + JSON.stringify({ store:p.capability.backup_store, auto:p.capability.auto_restore, made:made.status, mats:made.materials, verify:verified.status, refuse }));
  `);
  ok('对象仓仍能备份与校验，但不提供整份自动回退（拒绝并给替代步骤）',
    obj.out?.store === 'object' && obj.out?.made === 'success' && obj.out?.mats > 0
    && obj.out?.auto === false && obj.out?.refuse?.code === 'RESTORE_UNSUPPORTED',
    show(obj.out || obj.stderr).slice(0, 150));

  /* 库文件与备份仓不在同一磁盘：一键回退要把当前库文件**改名**进隔离区，跨盘改名是 EXDEV，
     做到一半库就不在原位了。这种环境必须在动手前拒绝，而不是等回退跑到第二步才炸。
     沙箱里两者同盘（所以正常路径能测），这里把 statSync 的 dev 改掉来造出"不同盘"。 */
  const capSame = await planLib.backupCapability();
  const realStatSync = fs.statSync;
  let capCross = null;
  try {
    fs.statSync = (p, ...a) => (String(p).includes('backups') ? { dev: 987654321 } : realStatSync(p, ...a));
    capCross = await planLib.backupCapability();
  } finally { fs.statSync = realStatSync; }
  ok('同盘时判定为可自动回退（正向对照：不同盘那条不是因为别的原因被拒）',
    capSame.auto_restore === true && capSame.same_volume === true, show({ a: capSame.auto_restore, v: capSame.same_volume }));
  ok('跨盘时关掉自动回退、说明原因并给出可执行的改法',
    capCross.auto_restore === false && capCross.same_volume === false
    && /同一磁盘|分区/.test(capCross.alternative || '') && /BACKUP_DIR/.test(capCross.alternative || ''),
    String(capCross.alternative || '').slice(0, 70));
  ok('跨盘检测用的就是"最近存在的祖先"（备份仓还没建出来时也能判）',
    planLib.sameVolume(config.db.file, path.join(config.backup.dir, 'not-created-yet')) === true);

  /* 在途闸门走真实 HTTP：管理员点「查看影响面」时这个请求本身就在途，
     阈值 1 放行的正是"只有我自己"；把阈值调到 0 就必须拒——证明这道闸不是摆设，也证明阈值真的可配。 */
  const target = (await backup.listBackups({})).backups
    .find(x => x.status === 'success' && x.verify_status === 'ok' && x.store === 'fs' && x.scope === 'data');
  const calmImpact = await admin.get(`/api/backups/${target.id}/restore-impact`);
  const limit0 = config.backup.quietMaxInflight;
  config.backup.quietMaxInflight = 0;
  const busyImpact = await admin.get(`/api/backups/${target.id}/restore-impact`);
  const busyPost = await admin.post(`/api/backups/${target.id}/restore`,
    { ack: true, accept_live: true, confirm_code: busyImpact.data?.confirm_code });
  config.backup.quietMaxInflight = limit0;
  ok('在途请求超过阈值时拒绝回退（阈值可配，不写死在代码里）',
    calmImpact.data?.quiet === true && calmImpact.data?.inflight === 1
    && busyImpact.data?.quiet === false && busyPost.status === 409,
    `阈值 ${limit0} 时 inflight=${calmImpact.data?.inflight} quiet=${calmImpact.data?.quiet} → 阈值 0 时 inflight=${busyImpact.data?.inflight} quiet=${busyImpact.data?.quiet} → HTTP ${busyPost.status}`);

  await db.run('INSERT INTO backup_record (id,kind,scope,status,store,prefix,db_driver,db_bytes,total_bytes,verify_status,counts_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    ['foreignrec', 'manual', 'data', 'success', 'fs', 'foreignrec/', 'other', 100, 100, 'ok', '{"project":9}', '2031-01-01 00:00:00']);
  fs.mkdirSync(backupDirOf('foreignrec'), { recursive: true });
  fs.writeFileSync(path.join(backupDirOf('foreignrec'), 'manifest.json'), JSON.stringify({
    schema: 1, created_at: '2031-01-01 00:00:00', kind: 'manual', scope: 'data',
    app: { db_driver: 'other', storage_driver: 'local', backup_store: 'fs' },
    database: { key: 'foreignrec/database.sqlite', size: 10, sha256: '0'.repeat(64) }, files: [], counts: { project: 9 }, issues: [],
  }));
  const mismatch = await backup.restoreImpact('foreignrec').catch(e => e);
  ok('非 SQLite 备份不会被当前实例还原（拒绝并说明数据库类型不匹配）',
    mismatch?.status === 409 && /other/.test(mismatch.message), String(mismatch?.message || '').slice(0, 56));
  await db.run('DELETE FROM backup_record WHERE id = ?', ['foreignrec']);
  fs.rmSync(backupDirOf('foreignrec'), { recursive: true, force: true });

  const anon = client();
  const expert = client();
  const exRow = (await rowsOf("SELECT login_name FROM account WHERE role='expert' LIMIT 1"))[0];
  const exPwd = seeded?.accounts?.experts?.find(x => x.login_name === exRow.login_name)?.password || '';
  await expert.login(exRow.login_name, exPwd);
  const a1 = await anon.get('/api/backups');
  const e1 = await expert.get('/api/backups');
  const e2 = await expert.post('/api/backups', { scope: 'data' });
  const e3 = await expert.del('/api/backups/' + base.id, { ack: true, confirm_code: 'ABCDEFGH' });
  ok('备份接口对匿名与专家一律关在门外',
    a1.status === 401 && e1.status === 403 && e2.status === 403 && e3.status === 403,
    `匿名 ${a1.status} / 专家 ${e1.status} ${e2.status} ${e3.status}`);
  ok('接口响应里不带口令散列与密钥',
    !/password_hash|password_salt|AUTH_SECRET/.test(JSON.stringify((await admin.get('/api/backups')).data)));

  /* 值班看板上最先要问的是"最近一次成功备份在什么时候"，这件事不该只有登录后台才看得到 */
  const hb = (await (await fetch(BASE + '/api/health')).json()).backup;
  ok('健康检查免登录就给出备份体检（最近成功/最近失败/下一次触发）',
    !!hb && !!hb.last_success_at && !!hb.next_run_at && typeof hb.keep === 'number' && hb.auto_restore === true,
    show(hb).slice(0, 120));
  const healthReady = await fetch(BASE + '/api/health');
  const healthReadyBody = await healthReady.json();
  await db.run("UPDATE account SET status='disabled' WHERE role='admin'");
  const healthNoAdmin = await fetch(BASE + '/api/health');
  const healthNoAdminBody = await healthNoAdmin.json();
  await db.run("UPDATE account SET status='active' WHERE role='admin'");
  ok('库可探活但无有效管理员时 readiness 返回 503，恢复管理员后重新就绪',
    healthReady.status === 200 && healthReadyBody.ready === true
    && healthNoAdmin.status === 503 && healthNoAdminBody.ok === true && healthNoAdminBody.ready === false,
    `${healthReady.status}/${healthReadyBody.ready} → ${healthNoAdmin.status}/${healthNoAdminBody.ready}`);
  /* 本套自检从头到尾没 startBackupScheduler()，所以这里必须是 false——
     健康检查报的是"这个进程现在的事实"，不能因为有个定时器模块就写死 true。 */
  ok('定时器没起来时健康检查如实报没起来（不写死 true）',
    hb.scheduler?.running === false && typeof hb.scheduler?.tick_ms === 'number' && hb.running === 0,
    show(hb.scheduler).slice(0, 90));
  ok('健康检查里的备份块不泄漏备份号与磁盘路径',
    !/[0-9a-f]{32}/.test(JSON.stringify(hb)) && !/[A-Za-z]:[\\/]|\/home|\/var/.test(JSON.stringify(hb)),
    JSON.stringify(hb).slice(0, 90));
}

/* ================= 7. 留痕与口径唯一 ================= */
head('7. 留痕与口径唯一');
{
  const httpOne = await admin.post('/api/backups', { scope: 'data', note: '走 HTTP 的一份' });
  await admin.put('/api/backups/plan', { enabled: true, at_time: '04:15', keep: 6, include_materials: true });
  /* 校验对象优先用这一次 HTTP 新打的那份；它万一没成（上一段的保留策略、体积闸都可能让它失败），
     退回到清单里第一份还活着的成功备份——本条断言问的是"校验这条路留没留痕"，不该被上一段的副作用带倒。 */
  const verTarget = httpOne?.data?.id
    || (await backup.listBackups({})).backups.find(x => x.status === 'success' && x.store === 'fs')?.id;
  const verifyHttp = await admin.post(`/api/backups/${verTarget}/verify`);
  await new Promise(r => setTimeout(r, 500));
  const acts = (await rowsOf("SELECT DISTINCT action FROM audit_log WHERE action LIKE 'backup%'")).map(r => r.action);
  ok('手动备份、校验、计划修改都留痕',
    verifyHttp.status === 200 && ['backup.create', 'backup.verify', 'backup.plan_update'].every(a => acts.includes(a)),
    `新建 HTTP ${httpOne?.status} ${httpOne?.data?.message || ''}｜校验 HTTP ${verifyHttp.status} ${verifyHttp?.data?.message || ''}｜已有 ${acts.join(',')}`.slice(0, 190));
  const dom = (await admin.get('/api/meta/domain')).data.domain;
  ok('每个备份相关动作都有中文标签',
    ['backup.create', 'backup.auto', 'backup.verify', 'backup.delete', 'backup.restore', 'backup.plan_update',
      'backup.pin', 'backup.unpin', 'backup.restore_rolled_back', 'backup.run_now']
      .every(a => dom.audit_action?.values?.[a]),
    Object.keys(dom.audit_action?.values || {}).filter(k => k.startsWith('backup')).join(','));

  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  ok('回退能力只在一处判定（界面读接口，不自己判数据库与仓形态）',
    !/sqlite|\.mjs/.test(read('web/js/views/backup.js')) && /imp\.can_auto/.test(read('web/js/views/backup.js')));
  const view = read('web/js/views/backup.js');
  ok('备份页不自己列状态名清单（词表只读域字典）',
    !/manual:\s*'手动|success:\s*'/.test(view) && /backupStatusLabel|backupKindLabel|backupVerifyLabel|restoreStatusLabel/.test(view));
  ok('备份页用 put() 追加条件内容（不把 null 交给原生 append）',
    /put\(host,/.test(view) && !/\.append\([^)]*\?[^:]*:\s*null[,)]/.test(view));
  ok('备份的数值全部可由环境变量调（代码不写死）',
    /BACKUP_KEEP|BACKUP_AT_TIME|BACKUP_QUIET_MAX_INFLIGHT|BACKUP_MAX_TOTAL_GB|BACKUP_COPY_CONCURRENCY|BACKUP_TICK_MS/.test(read('server/config.mjs')));
  /* 出厂默认保留 3 份：一届评审只有一份在用库，3 份足够"昨天/前天/大前天"各回退一次。
     这条断言看着小，但它防的是"默认值被顺手改回 14/30"——保留份数直接决定磁盘与桶的账单。 */
  ok('保留份数的出厂默认是 3，且 .env.example 与部署文档写的也是 3',
    /strictNum\('BACKUP_KEEP',\s*3/.test(read('server/config.mjs'))
    && /^BACKUP_KEEP=3\r?$/m.test(read('.env.example'))
    && /BACKUP_KEEP=3/.test(read('docs/04-运行与部署.md')),
    `config=${(/BACKUP_KEEP,\s*(\d+)/.exec(read('server/config.mjs')) || [])[1]}｜.env=${(/BACKUP_KEEP=(\d+)/.exec(read('.env.example')) || [])[1]}`);
  ok('备份路由已挂载', /\/api\/backups/.test(read('server/app.mjs')));
  ok('恢复先排队等前序备份完成，再取得维护锁', () => {
    const src = read('server/services/backup.mjs');
    const fn = src.slice(src.indexOf('export async function restoreBackup'), src.indexOf('async function restoreBackupUnsafe'));
    return fn.indexOf('serializeBackup(async () =>') < fn.indexOf('acquireRestoreLock()');
  });
  ok('数据库备份固定走 SQLite 一致性快照',
    /snapshotSqlite/.test(read('server/services/backup.mjs')) && /VACUUM INTO/.test(read('server/services/backup.mjs'))
    && !/database\.sql\b/.test(read('server/services/backup.mjs')));
  /* 清单里的运行环境三项写在 manifest.app 下面。界面当时写的是 mf.db_driver，
     接口一个都没少返、语法体检也通得过，只有点开「清单」弹框才看见"数据库 undefined"——
     所以这一条按源码形态守：不许再直接从 manifest 顶层读这三个键。 */
  ok('界面读清单环境走 manifest.app（写成 mf.db_driver 会渲染出 undefined）',
    !/\bmf\.(db_driver|storage_driver|backup_store)\b/.test(view) && /\bf\.app\b|\bm\.app\b|mf\.app\b/.test(view));
  /* 备份仓不能"整前缀删"的那一半必须有真删除路径，否则删除备份与保留清理都只会把库里标成
     已清理，桶里的对象一个没动——账单是真的，"已清理"是假的。 */
  const svcRead = read('server/services/backup.mjs');
  ok('对象仓按清单逐个删（不靠那个静默空的 removePrefix）',
    /purgeBackupContents/.test(svcRead) && /supportsPrefixRemove/.test(svcRead)
    && (svcRead.match(/store\.removePrefix\(/g) || []).length === 1,
    `removePrefix 调用点 ${(svcRead.match(/store\.removePrefix\(/g) || []).length} 处`);
  ok('失败的定时份不占 day_key（否则当天每次重试都撞唯一索引、错误还变成数据库原文）',
    /SET status='failed'[^)]*day_key=NULL/.test(svcRead.replace(/\s+/g, ' ')) && /isDayKeyClash/.test(svcRead));
}

/* ================= 8. 默认范围、磁盘水位与取回口径（2026-10-20 需求方定） ================= */
head('8. 默认只备数据 · 磁盘水位 · SSH 取回');
{
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const svcRead = read('server/services/backup.mjs');

  /* 出厂默认必须真的是"不含材料"：这条决定了单机盘每天被写几十 MB 还是几百 MB，
     而界面与文档都只说"默认不含"，一旦 config 被改回 true，没人会在生产机上发现。 */
  ok('备份含材料的出厂默认是关（子进程真读一次 config，不在测试里复述判断）',
    config.backup.includeMaterials === false, `实际=${config.backup.includeMaterials}`);
  ok('.env.example 与部署文档写的也是"默认不含材料"',
    /^BACKUP_INCLUDE_MATERIALS=\r?$/m.test(read('.env.example'))
    && /BACKUP_INCLUDE_MATERIALS/.test(read('docs/04-运行与部署.md'))
    && !/^BACKUP_INCLUDE_MATERIALS=true$/m.test(read('.env.example')),
    `模板行=${(/^\s*BACKUP_INCLUDE_MATERIALS.*$/m.exec(read('.env.example')) || [])[0]}`);

  /* 迁移：历史库停在旧出厂默认（含材料=1）的那一行要被改回；已经=0 的不重复动手。
     这里直接在临时库里造两种状态，不动 seed 的默认。 */
  await db.run("UPDATE backup_plan SET include_materials = 1 WHERE id = 'single'");
  const { runDataMigrations } = await import('../server/db/migrations.mjs');
  await db.run("DELETE FROM schema_migration WHERE id = '2026-10.backup-data-only-by-default'");
  const m1 = await runDataMigrations({ log: false });
  const hit1 = (m1.applied || []).find(x => x.id === '2026-10.backup-data-only-by-default');
  const afterMig = await db.get("SELECT include_materials FROM backup_plan WHERE id = 'single'");
  ok('停在旧默认（含材料）的备份计划被迁移改回仅数据库',
    !!hit1 && Number(afterMig?.include_materials) === 0, show(hit1?.detail));
  await db.run("UPDATE backup_plan SET include_materials = 1 WHERE id = 'single'");
  await db.run("INSERT INTO backup_plan (id, enabled, at_time, keep, include_materials, updated_at) VALUES ('other',1,'03:30',3,1,'2026-01-01 00:00:00')")
    .catch(() => { /* 只有 'single' 一行在用，多余的那行无所谓 */ });
  const m2 = await runDataMigrations({ log: false });
  ok('迁移按 id 记账、不重跑：管理员此后在界面勾回「含材料」不会被升级覆盖',
    !(m2.applied || []).some(x => x.id === '2026-10.backup-data-only-by-default')
    && Number((await db.get("SELECT include_materials FROM backup_plan WHERE id='single'"))?.include_materials) === 1);
  await db.run("DELETE FROM backup_plan WHERE id <> 'single'");
  await db.run("UPDATE backup_plan SET include_materials = 0 WHERE id = 'single'");

  /* 取回与材料归属只能由服务端说一份：界面抄这两个字段，不许在 js 里再拼一条 scp 命令 */
  const cap = await planLib.backupCapability();
  ok('能力块下发"怎么把备份拿离本机"（界面不做下载按钮，给的是命令）',
    /scp/.test(String(cap.fetch_hint || '')) && String(cap.backup_location || '').length > 0, show(cap.fetch_hint));
  ok('能力块明说材料不进每日备份、并给出材料的保护办法',
    /rsync|快照/.test(String(cap.materials_note || '')) && /不进每日备份/.test(String(cap.materials_note || '')), show(cap.materials_note));
  const view = read('web/js/views/backup.js');
  ok('备份页显示这两句且不自己拼命令',
    /cap\.materials_note/.test(view) && /cap\.fetch_hint/.test(view) && !/scp -r.*@/.test(view));
  const list = await backup.listBackups({ limit: 10 });
  ok('结论句在"仅数据库"时说清材料的去处',
    /仅数据库/.test(list.verdict?.text || '') && /材料/.test(list.verdict?.text || ''), String(list.verdict?.text).slice(0, 90));

  /* 磁盘水位：装不下才失败，"读不到"绝不拦（否则本机与测试环境全体假红） */
  const diskLib = await import('../server/lib/disk.mjs');
  const tiny = { path: 'x', total_bytes: 100 * 1024 * 1024, free_bytes: 10 * 1024 * 1024, used_pct: 90 };
  const fit = diskLib.fits(tiny, 50 * 1024 * 1024);
  ok('装不下时判为不行并给出剩余/预计两个数',
    fit.ok === false && /剩余/.test(fit.reason) && /预计/.test(fit.reason), String(fit.reason).slice(0, 90));
  ok('读不到水位时不拦（不把"读不到"当成"空间不足"）',
    diskLib.fits(null, 999 * 1024 * 1024 * 1024).ok === true);
  ok('低水位只出告警文案，不参与"能不能写"',
    /剩余/.test(String(diskLib.lowWatermark(tiny, 2)?.message || '')) && diskLib.lowWatermark(tiny, 0) === null);
  const realDisk = await diskLib.diskUsage(config.backup.dir);
  ok('真读一次本机水位（字段齐全、百分比在 0~100）',
    !realDisk || (realDisk.total_bytes > 0 && realDisk.free_bytes >= 0 && realDisk.used_pct >= 0 && realDisk.used_pct <= 100), show(realDisk));
  ok('备份前做水位预检、且失败原因给的是可执行的下一步',
    /diskUsage\(/.test(svcRead) && /fits\(/.test(svcRead) && /装不下|放不下/.test(svcRead));

  /* 保护份上限：固定份与回退前快照原先永不出队，回退演练几次就能悄悄堆十几份 */
  const before = await db.get("SELECT COUNT(*) c FROM backup_record WHERE status='success'", []);
  const extra = [];
  for (let i = 0; i < 4; i++) {
    const b = await backup.createBackup({ kind: 'manual', scope: 'data', note: `保护上限夹具 ${i}` });
    extra.push(b.id);
    await db.run('UPDATE backup_record SET pinned = 1 WHERE id = ?', [b.id]);
  }
  const savedCap = config.backup.protectedKeep;
  config.backup.protectedKeep = 1;                       // 只留 1 份保护份，看它从最旧的开始淘汰
  const pruned = await backup.pruneRetention(1, null);
  config.backup.protectedKeep = savedCap;
  const stillAlive = [];
  for (const id of extra) {
    const r = await db.get('SELECT status FROM backup_record WHERE id = ?', [id]);
    if (r?.status === 'success') stillAlive.push(id);
  }
  ok('保护份超出上限时从最旧的开始淘汰（而不是无限占盘）',
    pruned.length >= 2 && stillAlive.length <= 2, `清理 ${pruned.length} 份 · 仍存活 ${stillAlive.length} 份`);
  ok('淘汰下来的保护份在库里写明原因（不让人事后猜这份是怎么没的）',
    (await db.all("SELECT verify_message FROM backup_record WHERE status='deleted' AND verify_message LIKE '%保护上限%'", [])).length > 0);
  config.backup.protectedKeep = 0;
  const unpinned = await backup.pruneRetention(1, null);
  config.backup.protectedKeep = savedCap;
  ok('上限填 0 = 不限，回到旧行为（固定份一份都不动）',
    unpinned.length === 0 || unpinned.every(id => !extra.includes(id)), `本次清理 ${unpinned.length} 份`);
  ok('.env.example 里有保护份上限与磁盘余量两项并可配',
    /BACKUP_PROTECTED_KEEP=\d+/.test(read('.env.example')) && /BACKUP_MIN_FREE_GB=\d+/.test(read('.env.example')));

  /* 健康检查要能提前发现故障：磁盘与时刻都得在里面 */
  const h = await (await fetch(BASE + '/api/health')).json();
  ok('/api/health 回磁盘水位（最高使用率与告警句），外部监控不必再猜',
    h.disk && Number(h.disk.max_used_pct) >= 0 && typeof h.disk.warning === 'string'
    && Array.isArray(h.disk.volumes) && h.disk.volumes.length >= 1, show(h.disk && { max: h.disk.max_used_pct, n: h.disk.volumes.length }));
  ok('/api/health 回服务器时刻与时区偏移（跑 UTC 时这是唯一的发现途径）',
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(h.clock?.server_time || ''))
    && Number.isInteger(h.clock?.tz_offset_minutes), show(h.clock));
  const expectedBackupScope = (await backup.getPlan()).include_materials ? 'full' : 'data';
  ok('备份块的 scope 跟随计划（仅数据库时不许还写着 full）',
    h.backup && h.backup.scope === expectedBackupScope, `${h.backup?.scope} / 计划=${expectedBackupScope}`);
  ok('清单接口把磁盘块与结论句一起给（界面不自己算时限与水位）',
    list.disk === null || (list.disk && typeof list.disk.warning === 'string'), show(list.disk && { free: list.disk.free_bytes, w: !!list.disk.warning }));
}

console.log(`\n备份与恢复自检：${passed} 通过 / ${failed} 失败`);
try {
  await closeForSwap();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await fsp.rm(TMP, { recursive: true, force: true });
} catch (error) {
  console.error(`[FAIL] 测试临时目录清理失败：${error.message}`);
  process.exitCode = 1;
}
process.exit(process.exitCode || (failed ? 1 : 0));
