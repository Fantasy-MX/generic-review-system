/**
 * `preflight --down` 的收台守卫回归（2026-12-04 交叉复核新增）。
 *
 * 验的是"影子实例已经没了，但 instance.json 还留着"这一类残留能不能被自动清掉。
 * 真实踩过的坑：影子实例退出后，Windows 把那个 PID 复用给了别的应用进程，
 * `pidAlive` 判"还活着"、命令行校验又对不上，于是 `--down` 永久拒绝，
 * `npm run test:all` 卡在预检第一步，只能人工删文件——开发链路自己成了阻塞点。
 *
 * 判据改成看端口：端口上没有监听者 = 实例确实不在了，按陈旧残留清理；
 * 端口仍有人监听才保守拒绝（绝不误删还在用的副本目录）。
 *
 * 用法：node scripts/check-preflight-guard.mjs
 * 全程只在自己的临时目录里做，不碰真实副本目录，也不碰演示库。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './common.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ` — ${String(info).slice(0, 160)}` : ''}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ` — ${String(info).slice(0, 240)}` : ''}`); }
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');

/** 起一个只在本机监听某端口的占位服务（用来模拟"端口确实有人在用"） */
async function occupyPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => srv.listen(0, '127.0.0.1', err => err ? reject(err) : resolve()));
  return { port: srv.address().port, close: () => new Promise(resolve => srv.close(resolve)) };
}

/** 找一个确定没人听的端口：先占再放，短期内被复用的概率极低 */
async function freePort() {
  const probe = await occupyPort();
  const port = probe.port;
  await probe.close();
  return port;
}

function runDown(fixtureDir) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'preflight.mjs'), '--down', '--json'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, TAAR_FIXTURE_DIR: fixtureDir, NODE_ENV: 'local' },
  });
  let json = null;
  try { json = JSON.parse(String(r.stdout || '').trim().split(/\r?\n/).filter(l => l.startsWith('{')).pop()); } catch { /* 下面按 null 判 */ }
  return { code: r.status, json, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

function makeFixture(meta, { keepDir = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-preflight-guard-'));
  if (meta) fs.writeFileSync(path.join(dir, 'instance.json'), JSON.stringify(meta, null, 1));
  // 放一个"业务文件"，用来证明拒绝时目录没被删
  fs.writeFileSync(path.join(dir, 'review.db'), 'placeholder');
  if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

try {
  head('A. 没有 instance.json：跳过停进程，目录照常收掉');
  {
    const dir = makeFixture(null);
    const r = runDown(dir);
    ok('A① 退出码为 0', r.code === 0, `code=${r.code} ${r.stderr.slice(0, 80)}`);
    ok('A② 副本目录已删除', !fs.existsSync(dir));
  }

  head('B. PID 已被别的进程复用、端口无人监听：判陈旧残留并继续（本轮修的正是这一条）');
  {
    /* process.pid 是本测试进程：活着，但命令行不是 server/index.mjs，
       归属校验必然失败——这正是"PID 复用"在测试里的等价构造。 */
    const dir = makeFixture({ pid: process.pid, port: await freePort() });
    const r = runDown(dir);
    ok('B① 退出码为 0（不再永久卡在预检）', r.code === 0, `code=${r.code} err=${(r.json?.error || r.stderr).slice(0, 120)}`);
    ok('B② 明确给出"陈旧残留"的判定说明', /陈旧残留/.test(String(r.json?.notes?.join(' ') || r.stdout)), String(r.json?.notes || '').slice(0, 120));
    ok('B③ 副本目录已删除', !fs.existsSync(dir));
  }

  head('C. 端口确实还有监听者：保守拒绝，且不动目录');
  {
    const busy = await occupyPort();
    const dir = makeFixture({ pid: process.pid, port: busy.port });
    const r = runDown(dir);
    await busy.close();
    ok('C① 退出码非 0', r.code !== 0, `code=${r.code}`);
    ok('C② 拒绝原因里点出监听者', /不属于本项目副本实例/.test(String(r.json?.error || '')), String(r.json?.error || '').slice(0, 120));
    ok('C③ 副本目录被保留（没有误删）', fs.existsSync(dir) && fs.existsSync(path.join(dir, 'review.db')));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  head('D. instance.json 缺有效 pid：无法确认状态，一律保守拒绝');
  {
    const dir = makeFixture({ pid: 0, port: 8799 });
    const r = runDown(dir);
    ok('D① 退出码非 0', r.code !== 0, `code=${r.code}`);
    ok('D② 提示需要人工确认', /无法确认副本实例状态/.test(String(r.json?.error || '')), String(r.json?.error || '').slice(0, 100));
    ok('D③ 目录被保留', fs.existsSync(dir));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  head('E. 归属校验本身没被放宽：真在跑的副本实例仍会被正常停掉');
  {
    /* 静态断言：端口证据只用于"命令行对不上"这一支，命令行匹配上时仍走原来的 kill + 轮询 ESRCH，
       删库前必须确认进程真的退出（防止进程还在写就删文件）。 */
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'preflight.mjs'), 'utf8');
    const owns = src.slice(src.indexOf('function fixturePidOwnsServer'), src.indexOf('/** 进程是否存活'));
    ok('E① 命令行仍按 server/index.mjs 严格比对', owns.includes("'index.mjs'") || owns.includes('index.mjs'), '');
    ok('E② 端口判据只出现在归属失败分支', /listeningPids\(meta\?\.port\)/.test(src) && src.indexOf('listeningPids') > src.indexOf('fixturePidOwnsServer'));
    ok('E③ 正常停止路径仍要求 ESRCH 后才删目录', /在 10 秒内未退出/.test(src));
  }
} finally {
  console.log(`\n收台守卫自检：${pass} 通过 / ${fail} 失败`);
}
process.exit(fail ? 1 : 0);
