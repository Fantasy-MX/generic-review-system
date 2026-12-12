# 贡献指南

感谢你愿意改进本项目。请先读下面三节，再提 Issue / PR。

## 1. 开发环境

```bash
npm ci
npm run setup      # 建库 + 演示数据（会重置本机库，仅开发环境）
npm start
```

- Node.js 版本必须满足 `package.json` 的 `engines`。低于该线时启动会被拒绝（安全修复线要求），本地调试可临时 `NODE_ENV=local`。
- 不要提交 `data/`、`storage/`、`backups/`、`logs/`、`.env`：`.gitignore` 已排除，提 PR 前请用 `git status` 自查。

## 2. 提交前自检

```bash
npm run test:lint        # 未使用导入 / 未导入调用 / 常量出处
npm run test:arch        # 架构边界与模块依赖
npm run test:smoke       # 端到端冒烟（需先启动服务）
npm run test:robust      # 健壮性边界
```

- 改动涉及导入、分组、评分、汇总、备份时，请同时补一条回归用例（`scripts/check-*.mjs`），并在 `scripts/suite-items.mjs` 里登记。
- 涉及数据库结构变更，请同时改 `db/` 下的建表 SQL 与迁移脚本，并跑 `npm run test:sql`。
- 前端为**零构建**：不要引入打包器、不要加 CDN 外链、不要引入外部字体或付费图标。

## 3. 代码约定

- 服务端 `server/modules/` 只做参数校验、授权与响应装配；业务判断放 `server/services/`。
- 中文注释写「为什么」，不写「是什么」；错误文案面向使用者，能直接告诉他下一步做什么。
- 时间统一用 `YYYY-MM-DD HH:mm:ss` 字符串（与 `nowStr` 同族，字典序即时间序）。
- 新增可配置项：改 `server/config.mjs` 并在 `.env.example` 补齐「键 + 默认值 + 一句话理由」。

## 4. Issue 与 PR

- Bug 请附：复现步骤、期望结果、实际结果、Node 版本、相关日志片段（注意脱敏）。
- 功能建议请说明场景与影响面（是否触及权限、审计、并发、备份）。
- PR 请保持单一主题，描述里写清「改了什么、为什么、怎么验证」。
- 提交信息建议：`fix(导入): 修正…` / `feat(汇总): 增加…` / `docs: 补充…`。

## 5. 许可

提交的代码默认以本项目 LICENSE（MIT）授权。
