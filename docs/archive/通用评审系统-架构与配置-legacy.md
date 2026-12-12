# 通用评审系统：架构与评审类型配置

> 历史归档，仅用于追溯，不代表当前功能。现行文档见 [02-系统设计](../02-系统设计.md)。

本系统由教学成果奖网络评审系统独立演进而来，保留 Express + 原生 ESM + SQLite + 本地材料盘的分层单体架构。新系统默认使用自己的 `data/review.db`、`storage/`、`backups/` 和 `logs/`，应用端口统一为 **8788**；不共享原系统的运行数据。

## 1. 总体架构

- `server/modules/`：路由、鉴权、参数校验、响应装配。
- `server/services/`：评审类型、工作流、导入、材料、评分、汇总等业务规则。
- `server/db/`：SQLite 建表、幂等迁移、种子与通用测试夹具。
- `server/lib/`：配置校验、审计、存储、错误、幂等等通用设施。
- `web/`：零构建前端，复用表格、弹层、上传、预览与动态表单组件。

不引入微服务、Redis、消息队列或 BPMN 引擎。配置只能描述业务，不能执行 JavaScript、正则、任意路径或外部 URL。

## 2. 评审类型模型

1. `review_type`：类型目录，如 `teaching_award`、`teaching_reform`、`teaching_case`。
2. `review_type_version`：不可变版本，保存规范化 `config_json`、`schema_version` 与 `config_hash`。
3. `batch`：届次创建时绑定一个发布版本，固化 `effective_config_json` 与哈希。

运行中的届次不跟随类型最新版变化。已发布版本不能原地修改；调整配置必须新建草稿版本并重新发布。草稿保存、校验、发布和届次绑定均执行同一套配置校验。

## 3. 配置区

| 配置区 | 作用 |
| --- | --- |
| `meta` | 类型名称、评审对象称谓、说明、标签 |
| `fields` | 字段键、名称、类型、必填、枚举、校验、核心列或动态字段存储 |
| `materials` | 材料编码、名称、数量区间、扩展名、所属阶段 |
| `import_template` | 工作表名、列顺序、字段映射、转换器 |
| `workflow` | 线性阶段、轮次、动作、窗口与阶段配置 |
| `scoring` | 整体评分、指标评分或定性量规 |
| `summary` | 均分、去极值、票数、推荐或共识策略 |
| `capabilities` | 已启用的能力键 |

系统只接受已注册的能力、字段类型、材料扩展名、导入转换器、阶段类型和汇总策略。未知项会在发布前被拒绝。

### 3.1 导入列映射

- 每个 `import_template.columns[].key` 必须引用 `fields[].key`。
- 只有 `import_template.legacy=true` 才允许使用 `review-config.mjs` 中显式登记的 legacy 列白名单；该白名单与 `xlsx-import.mjs:IMPORT_COLUMNS` 同步，包含 42 个成果奖模板键。
- 非 legacy 配置即使某列 `kind=ignore`，也不能借忽略列绕过字段引用校验。
- 如提供 `field_key`，必须与 `key` 一致，避免表头映射和字段写入指向不同键。
- 发布校验会拒绝悬空列键、重复列键、缺表头、未知转换器和空非 legacy 模板。

### 3.2 汇总策略匹配

| 策略 | 评分模式 | 必须具备的能力/配置 |
| --- | --- | --- |
| `plain_avg` | `total_only` / `indicator` | 数值评分与汇总策略列表 |
| `drop_high_low` | `total_only` / `indicator` | `summary.drop_high`、`summary.drop_low` |
| `vote` | `total_only` / `indicator` | `summary_vote` 能力与 `summary.vote.threshold/quorum` |
| `recommendation` | `qualitative` | `recommendation` 能力与 `summary.recommendation.options` |
| `consensus` | `qualitative` | `consensus` 能力与 `summary.consensus.min_agree_ratio` |

`summary.default_strategy` 必须在 `strategies` 中。定性评分不得配置数值均分、去极值或 vote；推荐/共识不得用于数值评分。缺少能力或对应 `summary` 子配置是阻断错误，不是可忽略警告。

## 4. 三种响应模式

| 模式 | 专家填写 | 系统结果 |
| --- | --- | --- |
| `total_only` | 一个 0~满分的总分 | 自动判档，可均分/去极值 |
| `indicator` | 逐项填写 number 指标，遵守每项范围与权重 | 按权重计算总分并判档，可均分/去极值/vote |
| `qualitative` | 按量规填写 choice/text/boolean 等定性指标及推荐意见 | 不计算数值总分，输出推荐、票数或共识；缺失不显示为 0 分 |

indicator 模式至少一个指标，权重合计必须为 1；定性模式指标权重为 0，不配置数值分档。专家工作台和汇总表按届次冻结的模式展示，不要求所有专家都只填一个总分。

## 5. 数据模型扩展

新增核心表：

- `review_type`、`review_type_version`；
- `batch_stage`、`batch_stage_history`；
- `project_field_value`。

现有表扩展：

- `batch` 绑定类型版本与有效配置快照；
- `material` 增加 `requirement_code`；
- `score_template`、`score_indicator` 增加响应模式与值类型；
- `review_sheet`、`review_submission` 保存模板快照与配置哈希；
- `review_item`、`review_submission`、`summary_row` 保存通用 `value_json` / `result_json`；
- `assign_task` 增加 `stage_id`、`round_no`、`task_key`；
- `review_group`、`project_group_link` 增加阶段范围键；
- `summary_snapshot` 增加阶段、策略版本、输入指纹与范围键。

旧成果奖数据由 `teaching_award v1` 兼容配置承接，不重算旧分、不改写旧快照。真实数据迁移和停写割接按 `docs/04-运行与部署.md` 执行，不把测试夹具当作迁移结果。

## 6. 字段写入校验

`project-schema.mjs` 在拆分核心列、保存动态字段和配置导入时执行字段约束；不合法值返回 HTTP 400，不静默截断或把脏值转成 0/否。

- `required`：空字符串、null、空数组视为未填；配置导入按完整记录校验全部必填字段，单字段更新按本次提供的字段校验。
- `int/num/number`：只接受有限数字或严格数字字符串；整数类型拒绝小数，并执行 `min/max`。
- `boolean/bool`：接受显式 true/false、1/0、是/否、yes/no、on/off 等；拼写错误的值拒绝，不再一律当作 false。
- `choice/enum`：值必须命中 `options`；选项值按字符串规范化比较，拒绝对象、数组和空选项配置。
- `text/date`：拒绝对象/数组；文本执行 `max_length`，日期必须为真实 `YYYY-MM-DD`。
- `list`：数组或分隔符字符串转为列表，拒绝嵌套对象；每项执行 `max_length`。

## 7. 新增评审类型

管理员在“评审准备 → 评审类型”中操作：

1. 新建类型编码与名称。
2. 新建草稿版本。首次创建会以成果奖配置为可编辑起点。
3. 配置评审对象字段及存储位置。
4. 配置材料类型、数量、格式和阶段。
5. 配置 Excel 导入模板与列映射。
6. 配置线性评审阶段、轮次和评分方式。
7. 选择与评分模式、能力及 summary 子配置匹配的汇总策略。
8. 运行校验、示例试导和流程预览。
9. 发布版本。
10. 新建届次时选择该版本。

无需改代码即可配置：字段、材料数量与格式、Excel 列、使用现有动作/守卫的线性阶段、整体/指标/定性评分、已有汇总策略、术语与导出列。新预览引擎、新评分算法、新流程守卫、新外部通知通道或任意分支/循环仍需改代码并补注册表与测试。

## 8. 工作流

- 新届次以 `batch_stage` 为阶段状态权威，`batch.status` 只作粗粒度兼容投影。
- 首版支持顺序阶段、组内并行、阶段完成/跳过、轮次与截止窗口。
- 同一专家在同一评审对象的不同阶段可拥有不同 `task_key`。
- 旧成果奖届次使用 legacy 工作流，不补造阶段。

## 9. 导入与导出

- 配置单表解析预检：`POST /api/projects/import/configured/preview`。
- 配置单表预演/导入：`POST /api/projects/import/configured`；`dry_run=1|true` 只预演，不写库。
- dry-run 也按规范化标题预占：与库内已有标题或同批前一条 planned 行重复时，后续行当场标 `DUPLICATE_PROJECT` 并计入 `skipped`。
- 本服务层不写审计；正式导入（含部分成功）的汇总与逐行原因由调用路由记录。
- 成果奖 42 列模板继续由 legacy 适配器保证逐列兼容。
- 模板下载：`GET /api/export/import-template?batch_id=...`。
- 通用对象清单：`GET /api/export/generic-projects`；通用定性结果：`GET /api/export/generic-result`。
- 两类材料入口不要混用：`/api/projects/import-materials/*` 是“只导材料”，`/api/projects/import-package/*` 是“汇总表 + 材料包合并导入”。

## 10. 主要接口

- `/api/review-types`：类型、版本、校验、发布。
- `/api/meta/schema?batch_id=...`：届次冻结的有效配置。
- `/api/workflow/batches/:batchId/stages`：阶段查询与推进。
- `/api/review/task/:taskId/submit`：整体、指标或定性提交。
- `/api/summary/run`：数值或定性汇总快照。
- `/api/health`：公开运维 JSON；生产默认仅允许本机/内网监控访问。

## 11. 备份恢复与监控边界

- 定时备份默认只含数据库；`scope=full` 按 `material_version.storage_key` 与 `preview_key` 复制全部历史/当前材料及伴生预览对象，并生成逐文件 SHA256 清单。
- 异地恢复演练须按清单核查伴生 PDF；完整 full 备份恢复后应直接可预览，无需重新挂载/转换。
- RPO/RTO、异地副本频率、告警阈值和通知渠道均待部署确认；系统提供 health JSON、日志和 systemd 状态，不声称已接入外部监控。

## 12. 验证命令

```bash
npm run test:config
npm run test:generic
npm run test:lint
npm run test:arch
npm run test:sql
npm run test:all
```

测试数据在新系统独立 SQLite 测试库中生成，不复制原系统材料目录。第一阶段文档与静态检查不等于运行时验收；三种模式、真实数据割接、全量材料异地恢复和告警投递仍需在部署环境按 `docs/通用评审系统-运行与验收-legacy.md` 执行。
