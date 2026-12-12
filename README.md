# 通用评审系统（Generic Review System）

一套**可配置**的高校评审平台：同一份代码可同时承载教学成果奖、教学改革项目、教学案例等不同类型的评审，字段、材料要求、导入模板、评审阶段、评分模式与汇总策略都由「评审类型 → 类型版本 → 届次配置快照」三级模型驱动，运行中的届次不随类型更新而变化。

单机可跑：Node.js + SQLite + 本地材料盘，不依赖外部数据库或对象存储。

> **开源版本说明**
> 本仓库是脱敏后的通用版本：示例数据中的院校名称统一替换为「某某大学」，校徽替换为测试用占位图，含单位标识的图文手册未纳入。
> 与上游内部版本的差异见 [CHANGELOG.md](CHANGELOG.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 功能特性

- **多评审类型**：类型 → 不可变版本 → 届次有效配置快照；已启动的届次不受类型改动影响
- **可配置字段与材料**：字段、材料要求、Excel 导入模板、线性评审阶段、评分模式、汇总策略均可配
- **导入通道**：单表导入、材料包（ZIP）导入、只导材料、分片续传、大文件分批作业
- **专家端**：任务列表、材料同屏对比、汇总表打分、草稿、便签、提交与撤回
- **管理端**：届次与参数、评审类型、评审对象、专家、分组评委、评分汇总、导出、审计、备份恢复
- **权限**：超级管理员访问全部数据；部门管理员仅能管理自己新建或被分配管辖的届次
- **材料存储**：内容寻址 + 版本链；预览用绑定账号与版本的短时票据，不提供下载路由
- **备份恢复**：默认仅数据库，可手动执行含材料全量备份；恢复具备影响预览、维护闸、回退前快照与失败回滚
- **零构建前端**：原生 ES Modules，无前端依赖、无 CDN 外链

## 技术栈

| 层 | 选型 |
| --- | --- |
| 运行时 | Node.js（以 `package.json` 的 `engines` 为准，见「常见问题」） |
| 服务端 | Express 4 + 原生 ESM，无构建步骤 |
| 数据库 | `node:sqlite`（WAL、FIFO 写队列、事务与 CAS） |
| 材料存储 | 本地材料盘（内容寻址）；对象存储为可选分支（需自行安装 SDK） |
| 前端 | 原生 ES Modules + 手写组件，零打包 |
| 文档处理 | SheetJS（xlsx）、PDF.js（预览）、qpdf（可选线性化） |
| 部署 | systemd + Nginx 反代，HTTPS |

## 目录结构

```
server/            服务端
  start.mjs        进程入口
  app.mjs          中间件、路由挂载、静态资源
  config.mjs       环境变量与默认值（唯一配置入口）
  modules/         路由层
  services/        业务层：评审类型、导入、分组、评分、汇总、备份、通知
  db/              建表、迁移、种子、通用夹具
  lib/             通用设施：错误、审计、存储、压缩包、票据
web/               前端（零构建）
  js/views/        页面级视图
  js/flows/        跨页导入向导
  vendor/pdfjs/    PDF.js 运行时分发（Apache-2.0，见该目录 LICENSE）
db/                建表 SQL
scripts/           验收、预检、生成模板与压测
docs/              业务、架构、接口、运行、开发、专家指南
deploy/            systemd / Nginx 样例与装机步骤
templates/         Excel 导入模板
```

## 快速开始

环境依赖：Node.js（版本要求见 `package.json` 的 `engines`）、npm。可选 `qpdf`。

```bash
npm ci                 # 安装依赖
npm run setup          # 建库 + 写演示数据（仅本地开发，会重置本机数据库）
npm start              # 默认 http://127.0.0.1:8788
```

- 管理员账号：`admin`
- 初始口令：优先取 `.env` 的 `ADMIN_INIT_PASSWORD`；本机未配置时用出厂口令（见 `server/db/bootstrap.mjs`），**生产环境必须显式配置**
- 生成通用评审测试夹具：`npm run seed:generic`

```bash
npm run db:reset && npm run db:seed    # setup 的等价展开
npm run db:status                      # 看库状态
```

## 配置

所有配置集中在 `server/config.mjs`，通过环境变量覆盖；完整示例见 [.env.example](.env.example)（每个键都带中文注释与默认值出处）。

首次部署至少配置三项：

```bash
AUTH_SECRET=<32位以上随机串>          # 会话与预览票据的签名密钥，为空则拒绝启动
ADMIN_INIT_PASSWORD=<管理员初始口令>   # 生产环境必填
PUBLIC_BASE_URL=https://<你的域名>     # 生产环境需 https，否则拒绝启动
```

新增一种评审类型的方法见 [docs/02-系统设计.md](docs/02-系统设计.md)。

## 部署

```bash
deploy/generic-review.service    # systemd 单元（含沙箱写白名单）
deploy/generic-review-nginx.conf # 反代、安全头、上传体积、健康检查
deploy/装机步骤.md                # 从裸机到上线的完整步骤与排障
```

要点：`NODE_ENV=production`、`TRUST_PROXY=loopback`、HTTPS 对外地址、`storage` 与 `data` 挂稳定磁盘。

## 截图

> 占位：仓库未附带界面截图。用演示数据（`npm run setup` + `npm run seed:generic`）启动后可直接观察届次管理、评审类型配置、导入向导、专家待评列表与汇总打分页。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [docs/README.md](docs/README.md) | 文档索引与术语 |
| [01-业务与规则](docs/01-业务与规则.md) | 角色、评审流程、状态、材料、评分、汇总与不变量 |
| [02-系统设计](docs/02-系统设计.md) | 架构、数据模型、并发、存储、环境变量与新增评审类型 |
| [03-接口清单](docs/03-接口清单.md) | API 约定、路由、角色与关键契约 |
| [04-运行与部署](docs/04-运行与部署.md) | 本机运行、生产部署、迁移割接、备份恢复、监控与验收 |
| [05-开发与质量](docs/05-开发与质量.md) | 开发规范、数据库迁移、测试体系与发布检查 |
| [06-专家操作指南](docs/06-专家操作指南.md) | 专家登录、待评、材料查看、评分与常见问题 |

## 测试

```bash
npm run test:smoke      # 冒烟
npm run test:generic    # 通用评审端到端
npm run test:package    # 材料包导入
npm run test:robust     # 健壮性与边界
npm run test:lint       # 静态：未使用导入 / 未导入调用 / 常量出处
npm run test:arch       # 架构边界
npm run test:all        # 前置自检 + 全量回归套件
```

`npm run test:all` 会先预检并创建影子副本再执行全量回归。涉及写入的测试禁止直接连生产库。完整说明见 [05-开发与质量](docs/05-开发与质量.md)。

## 常见问题

**Q：启动报「不在官方修复线 / 生产环境拒绝启动」？**
按 `package.json` 的 `engines` 升级 Node.js（本项目对 `node:sqlite` 的修复线要求比同族系统更严）。低于该线只允许本地开发（`NODE_ENV=local`）验证。

**Q：能导入 RAR 材料包吗？**
不能。本开源版本移除了 RAR 解压链路（其 WASM 组件许可与 MIT 不同）。请先转成 `.zip`。单个 `.rar` 仍可作为**材料附件**上传（只保存、不解压）。

**Q：`npm run setup` 把数据库清空了？**
该命令就是「重置本机库 + 写演示数据」，只用于开发环境。生产用 `db:migrate`。

**Q：能不能同时跑多套评审？**
可以，用不同届次隔离；同一进程内共享 SQLite，写请求串行。要横向扩展需换数据库并做多实例改造，不在当前设计范围。

**Q：对象存储怎么开？**
默认本地材料盘。对象存储为可选分支，需自行 `npm install` 对应 SDK 并设 `STORAGE_DRIVER`，见文档 04。

**Q：没有短信通道能催办吗？**
可以。站内信与名单导出始终可用；短信为可选通道（公有云 SMS API），未配置时自动降级。

## 已知边界

- 材料包**仅支持 ZIP**（按文件头识别，不看后缀）；`.7z`、`.rar`、自解压 EXE 不支持；
- 数据库固定单机 SQLite；多实例需自行改造；
- 对象存储分支需自行安装 SDK，仓库默认不装；
- 短信通道为预留能力，未配置时只走站内信。

## 开源与许可

- 许可证：[MIT](LICENSE)
- 第三方组件与许可：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 本仓库示例数据、院校名称、图示均为占位内容，不含真实单位信息或个人信息。

MIT License，见 [LICENSE](LICENSE)。
