-- =============================================================
-- 教学成果奖网络评审系统 · 数据库结构（本地 SQLite 方言）
-- 版本 v1.1   生成时间 2026-10-15
-- 约定：
--   1) 主键统一 TEXT（UUIDv4 去横线 32 位），由应用层生成，保持对象身份稳定
--   2) 布尔用 INTEGER 0/1；时间统一 TEXT，ISO-8601 本地时间 'YYYY-MM-DD HH:MM:SS'
--   3) 结构化扩展字段统一存 JSON TEXT，字段名以 _json 结尾
--   4) 全部软删除用 status 标记；材料版本与评分修订只增不改
--   5) 幂等：写接口带 request_id 唯一约束，重复请求直接返回首次结果
-- =============================================================

PRAGMA foreign_keys = ON;

-- -------------------------------------------------------------
-- 1. 账号与角色
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS account (
  id             TEXT PRIMARY KEY,
  login_name     TEXT NOT NULL UNIQUE,              -- 登录账号（工号或自定义）
  name           TEXT NOT NULL,                     -- 姓名
  role           TEXT NOT NULL CHECK (role IN ('admin','department_admin','expert')),
  department_name TEXT,                             -- 部门管理员所属部门；超级管理员为空
  password_hash  TEXT NOT NULL,                     -- scrypt(password, salt)
  password_salt  TEXT NOT NULL,
  pwd_enc        TEXT,                              -- 初始口令的可解密副本（仅管理员可查看；专家自行改密后置空）
  pwd_updated_at TEXT,                              -- 口令更新时间
  must_change_pwd INTEGER NOT NULL DEFAULT 1,       -- 首登强制改密
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  failed_count   INTEGER NOT NULL DEFAULT 0,        -- 连续失败次数
  locked_until   TEXT,                              -- 锁定到期时间
  last_login_at  TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT
);

-- 专家档案（role='expert' 的账号 1:1）
CREATE TABLE IF NOT EXISTS expert_profile (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL UNIQUE REFERENCES account(id) ON DELETE CASCADE,
  org_name      TEXT,                              -- 工作单位（回避校验主依据）
  discipline    TEXT,                              -- 学科方向
  title         TEXT,                              -- 专业技术职称
  phone         TEXT,
  email         TEXT,
  avoid_orgs    TEXT NOT NULL DEFAULT '[]',        -- JSON: 回避单位列表
  avoid_projects TEXT NOT NULL DEFAULT '[]',       -- JSON: 回避成果ID列表（本人为完成人时）
  remark        TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_expert_discipline ON expert_profile(discipline);

-- -------------------------------------------------------------
-- 2. 评审类型、不可变版本与届次有效配置快照
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS review_type (
  id               TEXT PRIMARY KEY,
  code             TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  description      TEXT,
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  latest_version_id TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT
);

CREATE TABLE IF NOT EXISTS review_type_version (
  id             TEXT PRIMARY KEY,
  type_code      TEXT NOT NULL REFERENCES review_type(code) ON DELETE CASCADE,
  version_no     INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  schema_version INTEGER NOT NULL DEFAULT 1,
  config_json    TEXT NOT NULL,
  config_hash    TEXT NOT NULL,
  created_by     TEXT REFERENCES account(id),
  created_at     TEXT NOT NULL,
  published_at   TEXT,
  published_by   TEXT REFERENCES account(id),
  UNIQUE (type_code, version_no)
);

CREATE TABLE IF NOT EXISTS batch (
  id           TEXT PRIMARY KEY,
  year         INTEGER NOT NULL,
  code         TEXT NOT NULL UNIQUE,               -- 届次编号
  name         TEXT NOT NULL,                      -- 如 2026年高等教育（本科）教学成果奖
  level        TEXT NOT NULL DEFAULT '校级',        -- 校级/省级/国家级（影响默认参数）
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','importing','reviewing','summarized','archived')),
  auto_hold    INTEGER NOT NULL DEFAULT 0,          -- 1=人工回退/解锁后暂停自动推进
  review_start TEXT,                                -- 评审开始
  review_end   TEXT,                                -- 评审截止（撤回与修改的时间边界）
  review_type_code TEXT REFERENCES review_type(code),
  review_type_version_id TEXT REFERENCES review_type_version(id),
  effective_config_json TEXT,
  effective_config_hash TEXT,
  workflow_mode TEXT NOT NULL DEFAULT 'legacy' CHECK (workflow_mode IN ('legacy','stage')),
  created_by   TEXT REFERENCES account(id),
  created_at   TEXT NOT NULL,
  updated_at   TEXT
);

-- 届次管辖关系：创建人自动拥有管辖；超级管理员可追加部门管理员。
CREATE TABLE IF NOT EXISTS batch_manager (
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  account_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  relation    TEXT NOT NULL DEFAULT 'assigned' CHECK (relation IN ('creator','owner','assigned')),
  assigned_by TEXT REFERENCES account(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (batch_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_batch_manager_account ON batch_manager(account_id, batch_id);

-- 届次参数：所有上限、阈值、策略一律配置化，不写死在代码
CREATE TABLE IF NOT EXISTS batch_param (
  id         TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  param_key  TEXT NOT NULL,                        -- 见下方种子清单
  param_value TEXT NOT NULL,
  value_type TEXT NOT NULL DEFAULT 'int',          -- int|float|bool|json|text
  remark     TEXT,
  UNIQUE (batch_id, param_key)
);

CREATE TABLE IF NOT EXISTS batch_stage (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  stage_key   TEXT NOT NULL,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  ordinal     INTEGER NOT NULL,
  round_no    INTEGER NOT NULL DEFAULT 1,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','completed','skipped')),
  config_json TEXT NOT NULL DEFAULT '{}',
  review_start TEXT,
  review_end   TEXT,
  started_at  TEXT,
  completed_at TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (batch_id, stage_key)
);

CREATE TABLE IF NOT EXISTS batch_stage_history (
  id           TEXT PRIMARY KEY,
  batch_id     TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  from_stage_id TEXT REFERENCES batch_stage(id) ON DELETE SET NULL,
  to_stage_id   TEXT REFERENCES batch_stage(id) ON DELETE SET NULL,
  action       TEXT NOT NULL,
  reason       TEXT,
  actor_id     TEXT REFERENCES account(id),
  request_id   TEXT,
  created_at   TEXT NOT NULL
);

-- 阶段业务决策：资格通过/不通过、投票确认、结果确认/退回，均与阶段和对象绑定。
CREATE TABLE IF NOT EXISTS stage_decision (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  stage_id    TEXT NOT NULL REFERENCES batch_stage(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  outcome     TEXT NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  actor_id    TEXT REFERENCES account(id),
  source      TEXT NOT NULL DEFAULT 'manual',
  snapshot_id TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (stage_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_decision_batch_stage ON stage_decision(batch_id, stage_id, project_id);

-- -------------------------------------------------------------
-- 3. 评分表模板：指标项 / 权重 / 分档 / 区分度规则
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS score_template (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  total_score REAL NOT NULL DEFAULT 100 CHECK (total_score >= 0),
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  response_mode TEXT NOT NULL DEFAULT 'total_only' CHECK (response_mode IN ('total_only','indicator','qualitative')),
  version_no  INTEGER NOT NULL DEFAULT 1,
  config_hash TEXT,
  source_type_version_id TEXT REFERENCES review_type_version(id),
  created_at  TEXT NOT NULL,
  updated_at  TEXT
);

CREATE TABLE IF NOT EXISTS score_indicator (
  id          TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES score_template(id) ON DELETE CASCADE,
  code        TEXT NOT NULL,                       -- SCI/INN/EF/SPREAD
  name        TEXT NOT NULL,                       -- 成果科学性 …
  max_score   REAL NOT NULL,                       -- 该指标满分（分值）
  weight      REAL NOT NULL,                       -- 权重 0~1，同模板合计=1
  min_score   REAL NOT NULL DEFAULT 0,
  guide       TEXT,                                -- 评分指引（展示给专家）
  value_type  TEXT NOT NULL DEFAULT 'number' CHECK (value_type IN ('number','choice','text','boolean')),
  options_json TEXT NOT NULL DEFAULT '[]',
  required    INTEGER NOT NULL DEFAULT 0,
  sort        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (template_id, code)
);

-- 分档：90-100 优秀等，专家评分端常驻展示并用于档位一致性校验
CREATE TABLE IF NOT EXISTS grade_band (
  id          TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES score_template(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,                       -- 优秀/良好/一般/较差
  min_total   REAL NOT NULL,                       -- 含
  max_total   REAL NOT NULL,                       -- 含
  sort        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (template_id, name)
);

-- 区分度规则：阈值可配，命中后 warn 或 block
CREATE TABLE IF NOT EXISTS score_rule (
  id          TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES score_template(id) ON DELETE CASCADE,
  rule_key    TEXT NOT NULL,                       -- min_spread|max_band_ratio|min_std|per_indicator_max_ratio
  threshold   REAL NOT NULL,
  action      TEXT NOT NULL DEFAULT 'warn' CHECK (action IN ('warn','block')),
  message     TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1,
  UNIQUE (template_id, rule_key)
);

-- -------------------------------------------------------------
-- 4. 成果项目（评审对象）
-- 「成果的基本信息」只有七项：成果名称 / 单位推荐序号 / 第一完成人姓名 / 成果完成人 /
-- 类别代码 / 实践检验期（年）/ 是否为教改项目转化成果。
-- 关键词、曾获奖励、分类名称、起止与申请时间、申报书四章节正文都已从系统移除——
-- 正文与奖励等信息一律以申报书 PDF 为准（评审材料本身），结构化字段只留评审流程真正用到的。
-- recommend_unit 与 member_units 不属于基本信息，但必须保留：
--   材料包靠「推荐单位-第一完成人姓名」的文件夹名自动挂接，回避校验要靠这两列比对专家所在单位。
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS project (
  id              TEXT PRIMARY KEY,
  batch_id        TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  recommend_seq   INTEGER,                          -- 单位推荐序号（单位内部相对排序，不同成果允许重复）
  title           TEXT NOT NULL CHECK (length(title) <= 120),   -- 成果名称（表内「推荐成果名称」）
  category_code   TEXT,                             -- 类别代码 01..14（名称按 CATEGORY_14 现算，不落库）
  members_text    TEXT NOT NULL DEFAULT '',         -- 成果完成人「张三、李四、王五」（按总人数与各完成人姓名拼接）
  first_member_name TEXT,                           -- 第一完成人姓名
  recommend_unit  TEXT,                             -- 推荐单位（材料挂接 + 回避校验依据）
  member_units    TEXT,                             -- 成果参与单位（顿号分隔原文，回避校验依据）
  practice_years  REAL,                             -- 实践检验期（年）
  is_reform_outcome INTEGER NOT NULL DEFAULT 0,     -- 是否为教改项目转化成果
  status          TEXT NOT NULL DEFAULT 'imported'
                  CHECK (status IN ('imported','grouped','reviewing','done','summarized','locked')),
  source          TEXT NOT NULL DEFAULT 'import',   -- import|manual
  created_at      TEXT NOT NULL,
  updated_at      TEXT
  /* 推荐序号是"单位内部"的相对排序，不同成果之间允许重复，故不设 (batch_id, recommend_seq) 唯一约束 */
);
CREATE INDEX IF NOT EXISTS idx_project_batch ON project(batch_id, status);
-- 成果列表固定按 batch_id 过滤后依次按 recommend_seq,id 排序；id 用于同序号稳定分页。
CREATE INDEX IF NOT EXISTS idx_project_batch_seq ON project(batch_id, recommend_seq, id);
CREATE INDEX IF NOT EXISTS idx_project_cat ON project(category_code);

-- 类型自定义字段值；project 列映射字段仍写 project，未映射字段落这里。
CREATE TABLE IF NOT EXISTS project_field_value (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  field_key  TEXT NOT NULL,
  value_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  UNIQUE (project_id, field_key)
);

-- 申报书四章节表（project_section）已删除：正文只在申报书 PDF 里读，不再录入系统。

-- 主要完成人（≤10）
CREATE TABLE IF NOT EXISTS project_member (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,
  name       TEXT, staff_no TEXT, gender TEXT, last_edu TEXT,
  prof_title TEXT, gov_duty TEXT, specialty TEXT, work_unit TEXT,
  contribution TEXT,
  UNIQUE (project_id, ordinal)
);

-- 主要完成单位（≤5）
CREATE TABLE IF NOT EXISTS project_unit (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,
  name       TEXT, competent_dept TEXT, contact TEXT, phone TEXT, fax TEXT,
  zip TEXT, address TEXT, email TEXT, contribution TEXT,
  UNIQUE (project_id, ordinal)
);

-- 推荐单位意见表（project_note）已删除：它只被导入建成空占位行、界面无处可读，
-- 而这一节本来就在申报书 PDF 里（需求 §3.2）。存量库由一次性升级 2026-10.drop-project-note 撤表。

-- -------------------------------------------------------------
-- 5. 评审组
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS review_group (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  discipline  TEXT,                                -- 学科方向
  category_codes TEXT NOT NULL DEFAULT '[]',       -- JSON: 覆盖的成果分类代码
  min_projects INTEGER NOT NULL DEFAULT 1,
  max_projects INTEGER NOT NULL DEFAULT 20,
  min_experts  INTEGER NOT NULL DEFAULT 3,
  max_experts  INTEGER NOT NULL DEFAULT 15,
  review_start TEXT,                                 -- 本组评审开始时间（空=沿用届次；建组时抄一份届次的值）
  review_end   TEXT,                                 -- 本组评审截止时间（同上；改它不会动别的组）
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  ordinal     INTEGER,                               -- 组顺序：本届次内第几位（1..N），管理员可拖动调整；空=按建组先后
  stage_id    TEXT REFERENCES batch_stage(id) ON DELETE CASCADE,
  scope_key   TEXT NOT NULL DEFAULT 'legacy',
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_group_link (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  group_id    TEXT NOT NULL REFERENCES review_group(id) ON DELETE CASCADE,
  ordinal     INTEGER,                             -- 组内序号：本成果在该组内的排序位置（1..N），管理员可编辑
  moved_from  TEXT,                                -- 上次所在组（跨组调剂留痕）
  moved_at    TEXT,
  stage_id    TEXT REFERENCES batch_stage(id) ON DELETE CASCADE,
  scope_key   TEXT NOT NULL DEFAULT 'legacy',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_link_group ON project_group_link(group_id);
-- 成果列表/详情按 project_id 联接组关系；SQLite 需要显式索引保证联接效率。
CREATE INDEX IF NOT EXISTS idx_link_project ON project_group_link(project_id);
-- 注意：(group_id, ordinal) 复合索引不写在这里。老库执行本文件时 ordinal 还没补上（补列在 migrate 的
-- ensureColumns 之后），在此建索引会因"no such column"整份 schema 失败；它由 server/db/index.mjs 的
-- ensureIndexes() 在补列之后幂等创建。

-- 评审组的固定评委名单：组内全部成果一律由这几位专家评审，系统据此自动派发任务
CREATE TABLE IF NOT EXISTS group_expert (
  id         TEXT PRIMARY KEY,
  group_id   TEXT NOT NULL REFERENCES review_group(id) ON DELETE CASCADE,
  expert_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL DEFAULT 0,
  added_by   TEXT REFERENCES account(id),
  added_at   TEXT NOT NULL,
  UNIQUE (group_id, expert_id)
);
CREATE INDEX IF NOT EXISTS idx_ge_expert ON group_expert(expert_id);

-- -------------------------------------------------------------
-- 6. 材料与版本链（只增不删不改）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS material (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('application','annex','other')),
  requirement_code TEXT,
  name       TEXT NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  created_at TEXT NOT NULL,
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS material_version (
  id           TEXT PRIMARY KEY,
  material_id  TEXT NOT NULL REFERENCES material(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL,
  ver_no       INTEGER NOT NULL,
  storage_key  TEXT NOT NULL,                      -- 相对存储路径 / COS object key
  file_name    TEXT NOT NULL,
  ext          TEXT NOT NULL,
  mime         TEXT,
  size_bytes   INTEGER NOT NULL DEFAULT 0,
  sha256       TEXT NOT NULL,
  preview_key  TEXT,                               -- PDF 预览伴生文件（Word 场景）
  change_type  TEXT NOT NULL DEFAULT 'initial'
               CHECK (change_type IN ('initial','supplement','substantive')),
  change_note  TEXT,
  is_current   INTEGER NOT NULL DEFAULT 1,
  uploaded_by  TEXT REFERENCES account(id),
  created_at   TEXT NOT NULL,
  UNIQUE (material_id, ver_no)
);
CREATE INDEX IF NOT EXISTS idx_mv_proj ON material_version(project_id, is_current);
/* 同名覆盖导入前会按 storage_key 数一次引用（material.mjs 的 replaceCurrentVersion），
   版本表随每轮材料修订只增不减，没有这条索引就是每次覆盖导入全表扫。 */
CREATE INDEX IF NOT EXISTS idx_mv_key ON material_version(storage_key);

-- -------------------------------------------------------------
-- 7. 专家分配与评审任务
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS assign_task (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  group_id    TEXT REFERENCES review_group(id),
  expert_id   TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','in_progress','submitted','needs_recheck','resubmitted','replaced')),
  assign_method TEXT NOT NULL DEFAULT 'manual' CHECK (assign_method IN ('auto','manual','claim')),
  assigned_by TEXT REFERENCES account(id),
  assigned_at TEXT NOT NULL,
  claimed_at  TEXT,
  replaced_at TEXT,                                 -- 中途替换时间，原任务记录永久保留
  replaced_by TEXT,
  replace_reason TEXT,
  active_key  TEXT UNIQUE,                          -- 兼容字段：生效中= '<project>:<expert>'，历史= NULL
  stage_id    TEXT REFERENCES batch_stage(id) ON DELETE CASCADE,
  round_no    INTEGER NOT NULL DEFAULT 0,
  task_key    TEXT,
  request_id  TEXT UNIQUE                           -- 幂等
);
CREATE INDEX IF NOT EXISTS idx_task_expert ON assign_task(expert_id, status);
CREATE INDEX IF NOT EXISTS idx_task_batch ON assign_task(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_task_group ON assign_task(group_id, status);
-- 成果列表/看板/派发前校验都要按成果数有效任务（`WHERE t.project_id = p.id AND t.active_key IS NOT NULL`），
-- 这是逐行执行的关联子查询，必须由 project_id 索引支撑。
-- 100 项 × 15 位评委时整页会退化成对 assign_task 的反复全表扫，而且是同步单连接——一个请求卡住全部请求。
CREATE INDEX IF NOT EXISTS idx_task_project ON assign_task(project_id, active_key);

CREATE TABLE IF NOT EXISTS avoid_check_log (                       -- 回避校验结果留痕
  id         TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL,
  project_id TEXT NOT NULL,
  expert_id  TEXT NOT NULL,
  passed     INTEGER NOT NULL,                         -- 注意：1=命中回避、0=通过校验（历史命名与取值相反；接口层已改以 conflict 字段对外暴露）
  reasons    TEXT NOT NULL DEFAULT '[]',            -- JSON
  checked_at TEXT NOT NULL
);
-- 按成果回看回避判定（项目详情的"回避"页与留痕导出都走这条），显式补齐项目索引。
CREATE INDEX IF NOT EXISTS idx_avoid_proj ON avoid_check_log(project_id, expert_id);
/* 删除届次前要按届次数一遍回避留痕（batch-delete 的影响面清单），这张表每个「专家 × 成果」判定
   都会写一行，是增长最快的表之一，没有 batch_id 索引时删届次的预检会全表扫。 */
CREATE INDEX IF NOT EXISTS idx_avoid_batch ON avoid_check_log(batch_id);

-- 派发缺口：命中回避而被跳过的「专家 × 成果」。
-- 为什么单独成表而不是只看留痕：留痕回答"当时为什么没派"，而管理员现场要的是"现在还差哪几条、
-- 谁来补、补了没有"。没有这张表，应派 27 / 实派 25 就只是一个数字差，
-- 那 2 项成果会安静地少一位评委进入排名——评审结果最经不起追问的就是这种地方。
-- 唯一键保证反复派发不会堆出多条待办；补派成功后置为 resolved（不删行，缺口历史要能回看）。
CREATE TABLE IF NOT EXISTS assign_gap (
  id           TEXT PRIMARY KEY,
  batch_id     TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  group_id     TEXT REFERENCES review_group(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  expert_id    TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  reason       TEXT NOT NULL,                       -- 中文原因（来自回避校验）
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','accepted','resolved')),
  created_at   TEXT NOT NULL,
  accepted_at  TEXT,                                -- 管理员确认"就不补派了"的时刻
  accepted_by  TEXT,
  accept_note  TEXT,                                -- 接受不补派必须写原因（与撤回/解锁同口径）
  resolved_at  TEXT                                 -- 后来补派成功的时刻
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_gap_pair ON assign_gap(batch_id, project_id, expert_id);
CREATE INDEX IF NOT EXISTS idx_gap_batch ON assign_gap(batch_id, status);

-- -------------------------------------------------------------
-- 8. 评分：工作稿（sheet） + 提交版本（submission） + 单项分（item）
--    唯一有效分 = review_submission.current_key 唯一约束；重复提交追加新版本行，不覆盖
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS review_sheet (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL UNIQUE REFERENCES assign_task(id) ON DELETE CASCADE,
  batch_id      TEXT NOT NULL,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  expert_id     TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  template_id   TEXT NOT NULL REFERENCES score_template(id),
  draft_json    TEXT NOT NULL DEFAULT '{}',        -- 草稿：{items:{indicator_id:{score,comment}}, overall, grade}
  cur_sub_id    TEXT,                              -- 当前有效提交（指向 review_submission.id）
  submit_count  INTEGER NOT NULL DEFAULT 0,
  last_saved_at TEXT,
  submitted_at  TEXT,
  withdrawn_at  TEXT,
  updated_at    TEXT NOT NULL,
  stage_id      TEXT REFERENCES batch_stage(id) ON DELETE CASCADE,
  template_snapshot_json TEXT NOT NULL DEFAULT '{}',
  template_hash TEXT,
  request_id    TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_sheet_expert ON review_sheet(expert_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_sheet_project ON review_sheet(project_id);
/* 评分表页每次加载都要数"这张模板被多少份评分单用过"（锁定后禁止整体替换参考维度），
   原先是全表扫；一张评分单一行，几百位专家评几百项成果就是几万行。 */
CREATE INDEX IF NOT EXISTS idx_sheet_template ON review_sheet(template_id);

-- 每次正式提交生成一行，历史永久保留；current_key 保证同一任务只有一份有效分
CREATE TABLE IF NOT EXISTS review_submission (
  id            TEXT PRIMARY KEY,
  sheet_id      TEXT NOT NULL REFERENCES review_sheet(id) ON DELETE CASCADE,
  task_id       TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  expert_id     TEXT NOT NULL,
  batch_id      TEXT NOT NULL,
  ver_no        INTEGER NOT NULL,                  -- 1,2,3…
  total_score   REAL,
  overall_opinion TEXT NOT NULL DEFAULT '',
  overall_grade TEXT,                              -- 所选分档名
  ver_set_json  TEXT NOT NULL DEFAULT '{}',        -- 绑定材料版本集 {material_id: ver_no}
  status        TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current','history','withdrawn')),
  current_key   TEXT UNIQUE,                       -- = sheet_id 时表示有效分；否则 NULL
  origin        TEXT NOT NULL DEFAULT 'initial'
                CHECK (origin IN ('initial','revise','recheck')), -- 首次/截止前修改/材料更新后重评
  submitted_at  TEXT NOT NULL,
  deadline_at_submit TEXT,                 -- 提交那一刻的生效截止（组与届次取较早）；逾期判定用它，届次事后改早不追溯作废按期分
  invalidated_at TEXT,
  note          TEXT,
  stage_id      TEXT REFERENCES batch_stage(id) ON DELETE CASCADE,
  template_version_no INTEGER,
  template_snapshot_json TEXT NOT NULL DEFAULT '{}',
  template_hash TEXT,
  result_json   TEXT NOT NULL DEFAULT '{}',
  config_hash   TEXT,
  request_id    TEXT,                                -- 业务提交幂等号，与评分写入同事务
  UNIQUE (sheet_id, ver_no)
  -- (sheet_id, request_id) 唯一索引由 migrate 的 NEW_INDEXES 幂等创建
);
CREATE INDEX IF NOT EXISTS idx_sub_proj ON review_submission(project_id, status);
CREATE INDEX IF NOT EXISTS idx_sub_batch ON review_submission(batch_id, status);

-- 单项得分与单项意见（按提交版本保存）
CREATE TABLE IF NOT EXISTS review_item (
  id             TEXT PRIMARY KEY,
  submission_id  TEXT NOT NULL REFERENCES review_submission(id) ON DELETE CASCADE,
  indicator_id   TEXT NOT NULL REFERENCES score_indicator(id),
  indicator_code TEXT NOT NULL,
  indicator_name TEXT NOT NULL,
  score          REAL,
  max_score      REAL,
  comment        TEXT NOT NULL DEFAULT '',
  value_json     TEXT,
  sort           INTEGER NOT NULL DEFAULT 0,
  UNIQUE (submission_id, indicator_id)
);

-- 提交后修改进入修订记录
CREATE TABLE IF NOT EXISTS review_revision (
  id         TEXT PRIMARY KEY,
  sheet_id   TEXT NOT NULL REFERENCES review_sheet(id) ON DELETE CASCADE,
  from_ver   INTEGER NOT NULL,
  to_ver     INTEGER NOT NULL,
  old_total  REAL, new_total REAL,
  reason     TEXT,
  acted_by   TEXT NOT NULL,
  acted_at   TEXT NOT NULL
);

-- -------------------------------------------------------------
-- 9. 汇总快照（每次计算生成，不覆盖历史）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS summary_snapshot (
  id          TEXT PRIMARY KEY,
  batch_id    TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  group_id    TEXT,                                -- 为空表示全届次
  seq_no      INTEGER NOT NULL,                    -- 快照序号
  strategy    TEXT NOT NULL DEFAULT 'plain_avg'
              CHECK (strategy IN ('plain_avg','drop_high_low','vote','recommendation','consensus')),
  drop_high   INTEGER NOT NULL DEFAULT 0,
  drop_low    INTEGER NOT NULL DEFAULT 0,
  missing_policy TEXT NOT NULL DEFAULT 'exclude'
              CHECK (missing_policy IN ('exclude','zero','abort')),
  overdue_policy TEXT NOT NULL DEFAULT 'exclude'
              CHECK (overdue_policy IN ('exclude','include','abort')),
  locked      INTEGER NOT NULL DEFAULT 0,
  locked_at   TEXT,
  row_count   INTEGER NOT NULL DEFAULT 0,
  template_id TEXT,                                -- 生成时的评分表模板（口径漂移提示按它对比）
  template_total INTEGER,                          -- 生成时的模板满分：120→100 这类变化必须能被看见
  stage_id    TEXT REFERENCES batch_stage(id) ON DELETE CASCADE,
  strategy_version INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  input_hash  TEXT,
  scope_key   TEXT NOT NULL DEFAULT 'legacy',
  calc_by     TEXT REFERENCES account(id),
  calc_at     TEXT NOT NULL,
  request_id  TEXT UNIQUE
  -- 唯一序号范围由 migrate 的表达式索引保证：(batch_id, group_id, stage_id, seq_no)
);

CREATE TABLE IF NOT EXISTS summary_row (
  id          TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES summary_snapshot(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  rank_no     INTEGER,
  avg_total   REAL,
  band        TEXT,
  expert_count INTEGER NOT NULL DEFAULT 0,
  used_count   INTEGER NOT NULL DEFAULT 0,
  detail_json TEXT NOT NULL DEFAULT '[]',          -- 项目×专家得分明细（含去极值标记）
  result_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (snapshot_id, project_id)
);
CREATE INDEX IF NOT EXISTS idx_srow_rank ON summary_row(snapshot_id, rank_no);

-- -------------------------------------------------------------
-- 10. 催办 / 通知
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reminder (
  id         TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL,
  expert_id  TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
  channel    TEXT NOT NULL DEFAULT 'site' CHECK (channel IN ('site','email','sms')),
  content    TEXT NOT NULL,
  sent_by    TEXT REFERENCES account(id),
  sent_at    TEXT NOT NULL,
  read_at    TEXT
);
/* 站内信是专家每次进系统都要读的表，原先一条索引都没有：
   「我的提醒」按 expert_id 取最近 20 条、「全部已读」按 expert_id+read_at 批量 UPDATE，
   都是全表扫——提醒只增不删，一学期下来这张表会比 assign_task 还大。 */
CREATE INDEX IF NOT EXISTS idx_rem_expert ON reminder(expert_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_rem_batch ON reminder(batch_id);

-- 定时提醒计划：一条内置「截止前 N 小时」（kind='default'，随届次时间自动对齐）+ 任意条自定义时间点。
-- 为什么把"发过了没有"记在计划行上（sent_at）而不是去 reminder 表里查：
-- 提醒对象是"当时还没评完的人"，每次查都是一批不同的人；只有计划行本身能回答
-- "这一轮到底跑过没有"。sent_at 同时充当多实例的抢占锁（UPDATE ... WHERE sent_at IS NULL）。
-- default 行的 id 固定为 default:<batch_id>，天然唯一，不需要表达式部分索引。
CREATE TABLE IF NOT EXISTS reminder_plan (
  id         TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('default','custom')),
  at_time    TEXT NOT NULL,                          -- 本地时间串，到点即发（与 review_end 同一套时间口径）
  label      TEXT,                                   -- 管理员自己写的说明，如"第二轮催办"
  enabled    INTEGER NOT NULL DEFAULT 1,
  sent_at    TEXT,                                   -- 非空＝本轮已发过（幂等锁）
  sent_to    INTEGER NOT NULL DEFAULT 0,             -- 实发人数；0 且已发＝到点时没人需要催
  note       TEXT,                                   -- 本轮结果说明（无人可发 / 短信通道未配置 等）
  created_at TEXT NOT NULL,
  created_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_plan_due ON reminder_plan(enabled, sent_at, at_time);

-- -------------------------------------------------------------
-- 11. 操作留痕
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_log (
  id         TEXT PRIMARY KEY,
  batch_id   TEXT,
  actor_id   TEXT,
  actor_role TEXT,
  action     TEXT NOT NULL,                        -- project.import / task.assign / sheet.submit …
  object_type TEXT NOT NULL,                       -- project|material|task|sheet|snapshot|account|batch
  object_id  TEXT,
  object_label TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  ip         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_proj ON audit_log(object_type, object_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_log(actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_batch ON audit_log(batch_id, created_at);
/* 日志页默认按时间倒序取 50 条，并顺带算 COUNT(*) 与 MIN/MAX(created_at) 摘要；
   不带任何筛选条件时上面三条都用不上（它们的首列不是 created_at），只能全表扫。
   audit_log 是全系统增长最快的一张表——每次导入、派发、提交、预览被拒都写一行。 */
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at);

-- -------------------------------------------------------------
-- 12. 成果分类字典：不建表。14 类只在 server/services/states.mjs 的 CATEGORY_14 定义一份，
--     经 GET /api/meta/domain 下发；库里再存一份就要负责与代码同步，而代码才是导入解析用的那一份。
--     类别名称一律按代码现算（categoryName(code)），project 表也不存 category_name。
-- -------------------------------------------------------------

-- -------------------------------------------------------------
-- 13. 幂等请求登记表
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS idempotency_key (
  request_id  TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
/* 每小时清一次过期幂等记录（按 created_at 删），没有索引就是每小时全表扫一次。 */
CREATE INDEX IF NOT EXISTS idx_idem_time ON idempotency_key(created_at);

-- -------------------------------------------------------------
-- 14. 大文件分片上传会话（材料包 GB 级：分片走对象存储分块上传，跨实例可续传）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS upload_session (
  id            TEXT PRIMARY KEY,
  batch_id      TEXT NOT NULL,
  created_by    TEXT,
  mode          TEXT NOT NULL,                       -- materials_package | package
  file_name     TEXT,
  size_bytes    INTEGER NOT NULL,
  sha256        TEXT,                                 -- 客户端声明的整包指纹（可空：大文件哈希太慢）
  chunk_size    INTEGER NOT NULL,
  chunk_total   INTEGER NOT NULL,
  upload_id     TEXT,                                 -- 对象存储侧的分块上传号
  package_key   TEXT,                                 -- 合并后的最终存储键
  status        TEXT NOT NULL,                        -- uploading | merged | failed | cancelled | expired
  received_json TEXT,                                 -- 已收分片清单（序号/字节/指纹），界面与续传都用它
  error         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT,
  expires_at    TEXT
);
-- 会话列表按届次取、回收过期会话按 expires_at 扫（现在每分钟都扫一次），两条索引分别支撑。
CREATE INDEX IF NOT EXISTS idx_upload_batch ON upload_session(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_upload_expire ON upload_session(expires_at);

-- -------------------------------------------------------------
-- 15. 导入作业（分批推进、逐条幂等、可续跑可重试）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS import_job (
  id           TEXT PRIMARY KEY,
  batch_id     TEXT NOT NULL,
  upload_id    TEXT,
  mode         TEXT NOT NULL,                         -- materials_only | package
  status       TEXT NOT NULL,                         -- planning | planned | running | done | failed | cancelled（planning＝正在解析包，建作业的第一态）
  file_name    TEXT,
  package_key  TEXT,
  package_bytes INTEGER NOT NULL DEFAULT 0,
  total_items  INTEGER NOT NULL DEFAULT 0,
  done_items   INTEGER NOT NULL DEFAULT 0,
  failed_items INTEGER NOT NULL DEFAULT 0,
  stats_json   TEXT,
  profile_code TEXT,
  config_hash  TEXT,
  note         TEXT,
  error        TEXT,
  created_by   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT,
  finished_at  TEXT
);
-- 届次下的作业列表与"这个届次还有几个没跑完"的判定
CREATE INDEX IF NOT EXISTS idx_job_batch ON import_job(batch_id, created_at);

CREATE TABLE IF NOT EXISTS import_job_item (
  id            TEXT PRIMARY KEY,
  job_id        TEXT NOT NULL,
  ordinal       INTEGER NOT NULL,
  project_id    TEXT,
  recommend_seq INTEGER,
  title         TEXT,
  folder        TEXT,
  kind          TEXT,
  file_path     TEXT,
  file_name     TEXT,
  size_bytes    INTEGER,
  action        TEXT,                                 -- initial | replace(同名覆盖,不记历史) | unchanged | kept(评审已开始) | skip | new_version(旧作业口径)
  status        TEXT NOT NULL,                        -- pending | doing | done | replaced | unchanged | kept | declined | skipped | failed | cancelled
  sha256        TEXT,
  version_id    TEXT,
  ver_no        INTEGER,
  attempts      INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  payload_json  TEXT NOT NULL DEFAULT '{}',
  updated_at    TEXT
);
-- 分批推进每次都是"取这个作业里 status='pending' 的前 N 条，按 ordinal 稳定排序"
CREATE INDEX IF NOT EXISTS idx_item_job ON import_job_item(job_id, ordinal);

-- -------------------------------------------------------------
-- 16. 数据迁移记账（一次性数据升级只跑一遍，跑过就登记）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migration (
  id         TEXT PRIMARY KEY,
  title      TEXT,
  applied_at TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'data',
  checksum   TEXT,
  status     TEXT NOT NULL DEFAULT 'applied'
);

-- -------------------------------------------------------------
-- 17. 备份计划（系统级、与届次无关；数值只在这一处定义，界面读接口不抄默认值）
--     at_time 是"每天几点几分"的本地时刻串；enabled=0 时定时不触发，手动仍可。
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS backup_plan (
  id                 TEXT PRIMARY KEY CHECK (id = 'single'),
  enabled            INTEGER NOT NULL DEFAULT 1,
  at_time            TEXT NOT NULL DEFAULT '03:30',
  keep               INTEGER NOT NULL DEFAULT 3,           -- 保留最近 N 份成功备份（与 config.backup.keep 同默认）
  include_materials  INTEGER NOT NULL DEFAULT 0,           -- 每日备份默认仅数据库；含材料须显式开启
  updated_at         TEXT,
  updated_by         TEXT
);

-- -------------------------------------------------------------
-- 18. 备份记录（一份备份 = 一个备份仓前缀：数据库快照 + 可选材料 + 清单）
--     day_key 只在定时备份上写日期，靠唯一索引让多实例同一天只落一份；
--     手动备份 day_key 为 NULL，唯一索引允许任意多条 NULL，因此不会互相顶掉。
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS backup_record (
  id               TEXT PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('manual','scheduled','pre_restore')),
  scope            TEXT NOT NULL CHECK (scope IN ('data','full')),
  status           TEXT NOT NULL CHECK (status IN ('running','success','failed','deleted')),
  store            TEXT NOT NULL,                          -- fs | object（备份仓形态，与材料存储无关）
  prefix           TEXT NOT NULL,                          -- 备份仓内键前缀 backups/<id>/
  db_driver        TEXT NOT NULL,                          -- 固定 sqlite，用于恢复清单校验
  storage_driver   TEXT,                                   -- local | cloudbase（材料来源）
  db_file          TEXT,                                   -- 数据库快照在备份仓内的键
  db_bytes         INTEGER NOT NULL DEFAULT 0,
  db_sha256        TEXT,
  material_count   INTEGER NOT NULL DEFAULT 0,
  material_bytes   INTEGER NOT NULL DEFAULT 0,
  total_bytes      INTEGER NOT NULL DEFAULT 0,
  counts_json      TEXT,                                   -- 备份时各表行数（回退前后对账）
  manifest_json    TEXT,                                   -- 逐文件 {key,size,sha256}，校验就比这个
  verify_status    TEXT NOT NULL DEFAULT 'unverified'
                   CHECK (verify_status IN ('unverified','ok','bad')),
  verify_at        TEXT,
  verify_message   TEXT,
  pinned           INTEGER NOT NULL DEFAULT 0,             -- 固定份：保留策略不得自动清理
  note             TEXT,
  error            TEXT,
  -- 跑这份备份的实例身份与最近一次心跳：开机收台只回收"自己家的"或"心跳超龄的"running 行，
  -- 否则 B 实例发布重启时会把 A 实例**正在写**的备份标成失败并按清单删掉它已写好的对象。
  run_host         TEXT,
  heartbeat_at     TEXT,
  -- 入库顺序号：created_at 只到秒，同一秒内连打几份时"最近 keep 份"必须有个确定的先后，
  -- 否则只能按随机 id 排——那会让保留策略删掉刚备好的那份、留下更旧的一份。
  seq_no           INTEGER NOT NULL DEFAULT 0,
  day_key          TEXT,
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT,
  finished_at      TEXT,
  UNIQUE (day_key)
);
CREATE INDEX IF NOT EXISTS idx_backup_time ON backup_record(status, created_at);

-- -------------------------------------------------------------
-- 19. 回退作业（"一键回退"必须能回答：现在到哪一步、失败了有没有退回去）
--     pre_restore_id 是回退前自动生成的那份快照；回滚就是把它还原回去。
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS restore_job (
  id              TEXT PRIMARY KEY,
  backup_id       TEXT NOT NULL,
  pre_restore_id  TEXT,
  status          TEXT NOT NULL CHECK (status IN ('pending','applying_db','applying_materials','verifying','rolled_back','done','failed')),
  store           TEXT NOT NULL,
  rolled_back     INTEGER NOT NULL DEFAULT 0,
  message         TEXT,
  error           TEXT,
  created_by      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT,
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_restore_time ON restore_job(created_at);

-- -------------------------------------------------------------
-- 20. 应用实例心跳（恢复换库前用于拒绝仍在线的其他实例）
--     instance_id 由部署环境注入；未注入时使用主机名 + 进程号 + 随机尾。
--     时间沿用本地 'YYYY-MM-DD HH:MM:SS'，字典序即时间序。
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS instance_heartbeat (
  instance_id TEXT PRIMARY KEY,
  pid         INTEGER NOT NULL,
  last_seen   TEXT NOT NULL,
  started_at  TEXT NOT NULL
);

