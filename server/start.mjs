/** 生产启动包装：配置加载失败发生在 index.mjs 之前，也能落一份 startup.log。 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const logFile = process.env.ERROR_LOG_FILE || path.join(root, 'logs', 'errors.log');
try {
  await import('./index.mjs');
} catch (error) {
  const message = String(error?.stack || error?.message || error);
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(path.join(path.dirname(logFile), 'startup.log'), `${new Date().toISOString()} [refused] ${message}\n`);
  } catch { /* 日志落盘失败不能掩盖原始启动错误 */ }
  console.error(`[启动被拒绝] ${message}`);
  process.exit(1);
}
