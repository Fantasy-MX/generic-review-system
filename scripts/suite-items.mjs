/**
 * 全量回归的**条目清单**（唯一出处）。
 * 新增测试必须在 package.json 与本文数组同时登记；模块加载时做双向差异校验，漏注册立即报错。
 * 顺序：先静态与结构，再流程/专项，最后重 IO 与压测。
 */
import fs from 'node:fs';

export const SUITE_ITEMS = [
  /* 静态与结构（不起实例也能判，先跑省时间） */
  'test:lint', 'test:config', 'test:generic', 'test:storage', 'test:rsi-stability', 'test:rsi-features', 'test:rsi2-workflow', 'test:rsi2-import', 'test:rsi2-hardening', 'test:rsi3-upload', 'test:route-guards', 'test:review1130', 'test:deep-audit', 'test:concurrency-audit', 'test:query-perf', 'test:assign-perf', 'test:maintenance', 'test:login-guard', 'test:fixture-teardown', 'test:arch', 'test:sql', 'test:busy', 'test:unzip', 'test:archive-limits',
  /* 主流程与契约 */
  'test:smoke', 'test:contract', 'test:flow', 'test:basic', 'test:readiness',
  /* 导入族（表 / 材料包 / 建组评委派发 / 分批 / 阶段分流） */
  'test:package', 'test:panel', 'test:groupname', 'test:stage', 'test:large', 'test:exports',
  /* 分组、分配与评审动作 */
  'test:gate', 'test:groupwin', 'test:withdraw', 'test:grouporder', 'test:batchauto', 'test:scoring', 'test:gap', 'test:preview',
  /* 材料字节处理：与 preview 同属落库路径 */
  'test:linearize',
  /* 账号、口令与通知 */
  'test:captcha', 'test:password', 'test:reminder', 'test:misc',
  /* 界面与工程边界 */
  'test:adminux', 'test:robust', 'test:staleness',
  /* 备份与并发、外部报告复核 */
  'test:backup', 'test:concurrent', 'test:cross', 'test:crossfix', 'test:reviewtypeux', 'test:rolescope',
  /* 压测放最末 */
  'test:perf',
];

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const excluded = new Set(['test:all', 'test:suite', 'test:preflight']);
const registered = new Set(SUITE_ITEMS);
const declared = Object.keys(pkg.scripts || {}).filter(k => k.startsWith('test:') && !excluded.has(k));
const missing = declared.filter(k => !registered.has(k));
const unknown = [...registered].filter(k => !declared.includes(k));
if (missing.length || unknown.length || registered.size !== SUITE_ITEMS.length) {
  throw new Error(`回归清单与 package.json 不一致：漏注册=${missing.join(',') || '无'}；无效条目=${unknown.join(',') || '无'}；重复=${registered.size !== SUITE_ITEMS.length ? '有' : '无'}`);
}
