import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import config from '../config.mjs';

/**
 * 版本标识：给"一边评审、一边优化"用的最小基础设施。
 *
 * 静态资源已经是 must-revalidate（见 lib/gzip.mjs），刷新页面一定拿到新版；
 * 唯一的风险是"页面开着不动，管理员在这期间发了版"——已加载的模块还是旧的，
 * 之后懒加载的视图却是新的，两套版本混在一个页面里就会出莫名其妙的错。
 * 所以服务端要把"我是哪一版"说清楚，前端定期问一句，发现换版了就提示用户主动刷新，
 * 而不是等它自己坏掉。
 *
 * buildId 的取法：部署时注入 APP_BUILD_ID 最准（镜像 tag / 流水线号都行）；
 * 没注入时退化为"前端源码清单指纹"——把 web 下每个文件的路径、字节数与**内容摘要**排序后哈希。
 * 不用 mtime，是因为多实例部署时同一镜像的 mtime 各不相同，按它算实例 A/B 会各报一个版本；
 * 只按字节数也不行：把一份 JS 换成同样大小的新文件时版本号不变，开着的页面收不到更新提示，
 * 影子副本的 server_src 还会把"同尺寸服务端改动"误判为未变（假绿）。
 */
const startedAt = new Date().toISOString();

function fingerprint(root) {
  const files = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(js|mjs|css|html)$/.test(e.name)) continue;
      try {
        const buf = fs.readFileSync(p);
        const digest = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
        files.push(`${path.relative(root, p).replace(/\\/g, '/')}:${buf.length}:${digest}`);
      } catch { /* 读不到的跳过，指纹少一项只是更宽松 */ }
    }
  };
  walk(root);
  files.sort();
  if (!files.length) return 'no-web-files';
  return crypto.createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 16);
}

const buildId = String(process.env.APP_BUILD_ID || '').trim() || `src-${fingerprint(path.join(config.root, 'web'))}`;

/**
 * 服务端源码指纹。为什么单独来一份：`buildId` 只按 `web/` 算，改 `server/**` 它是不动的，
 * 而影子副本那台实例是 `node server/index.mjs` 起来的**不带 --watch**——
 * 于是"改了服务端 → 跑回归 → 全绿"里有一种假绿：实例里跑的还是改之前那份代码
 * （本轮 `snapshotStaleness` 加 `expired` 后就撞上过，新字段在健康响应里迟迟不出现）。
 * 现在 preflight 把它记进 instance.json，run-suite 开跑前先对一次，对不上就拒绝跑并教怎么重启。
 */
const serverSrcId = `srv-${fingerprint(path.join(config.root, 'server'))}`;

export const versionInfo = () => ({ build: buildId, server_src: serverSrcId, started_at: startedAt, env: config.env });
export const buildIdOf = () => buildId;
export const serverSrcOf = () => serverSrcId;
