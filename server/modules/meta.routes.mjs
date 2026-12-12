import { Router } from 'express';
import { h, ok } from '../lib/http.mjs';
import { requireRole } from '../lib/auth.mjs';
import { DOMAIN_STATE, REVIEW_STARTED_STATUSES } from '../services/states.mjs';
import { RECALLABLE_STATES, SCORED_STATES } from '../services/grouping.mjs';
import { IMPORT_MATERIALS } from '../services/xlsx-import.mjs';
import { IMPORT_ITEM_STATUS, IMPORT_ACTIONS, IMPORT_JOB_LIMITS, OVERWRITE_MODE_LABEL } from '../services/import-job.mjs';
import { ALL_STRATEGY_KEYS } from '../services/summary.mjs';
import { RETIRED_PARAM_KEYS, paramDef, STRATEGY_LABEL, MISSING_POLICY_LABEL, OVERDUE_POLICY_LABEL } from '../lib/params.mjs';
import { AUDIT_ACTION_LABELS, AUDIT_OBJECT_LABELS } from '../lib/audit.mjs';
import { versionInfo } from '../lib/version.mjs';
import { getBatchSchema } from '../services/review-type.mjs';
import { db } from '../db/index.mjs';
import { assertBatchAccess, isManagement } from '../lib/access.mjs';
import { forbidden } from '../lib/errors.mjs';

const r = Router();

/**
 * 字典与元数据出口（唯一事实来源在服务端）。
 *
 * 为什么要有这一层：状态标签、可推进边、材料类型、汇总策略这些"词表"以前在前端被抄了六份
 * （TASK_LABEL 出现在 console/dashboard/grid/mytasks/panel/projects），服务端加一个状态，
 * 界面就会露出一串英文 key；改一处忘五处是这类系统最常见的"小改动引发线上难看"。
 * 现在前端只保留一份兜底默认值，启动时用这里的返回覆盖，之后加状态/加材料只改服务端一行。
 *
 * 约定：只增不改不删。要给某个值换说法，改服务端字典即可（历史留痕里存的是 key，不是中文）。
 */
r.get('/domain', requireRole(), h(async (req, res) => ok(res, {
  domain: {
    ...DOMAIN_STATE,
    materials: IMPORT_MATERIALS.map(m => ({ kind: m.kind, name: m.name, sort: m.sort })),
    import_item_status: { values: IMPORT_ITEM_STATUS },
    import_action: { values: IMPORT_ACTIONS },
    /* 批量导入的阶段口径也只有一份：哪些届次状态算"评审已开始"、同名文件有几种处理方式，
       界面拿来就显示，不再自己数 reviewing/summarized/archived。 */
    overwrite_mode: { values: OVERWRITE_MODE_LABEL },
    review_started_statuses: REVIEW_STARTED_STATUSES,
    /* 哪些任务状态"还能收回"、哪些"已经带了分数"：改分组的闸门文案按这一份渲染。
       界面自己数 pending/in_progress 的话，状态机一改就会和真实闸门对不上。 */
    task_recall: { recallable: RECALLABLE_STATES, scored: SCORED_STATES },
    // 键名与届次参数键一致：界面上 def.key 直接就是字典分组名，新增枚举参数不用改前端
    summary_strategy: { values: STRATEGY_LABEL, keys: ALL_STRATEGY_KEYS },
    summary_missing_policy: { values: MISSING_POLICY_LABEL, keys: paramDef('summary_missing_policy')?.options || [] },
    summary_overdue_policy: { values: OVERDUE_POLICY_LABEL, keys: paramDef('summary_overdue_policy')?.options || [] },
    retired_param_keys: RETIRED_PARAM_KEYS,
    audit_action: { values: AUDIT_ACTION_LABELS },
    audit_object: { values: AUDIT_OBJECT_LABELS },
  },
  limits: IMPORT_JOB_LIMITS,
})));

r.get('/schema', requireRole(), h(async (req, res) => {
  const batchId = String(req.query.batch_id || '').trim();
  if (!batchId) return ok(res, { schema: null, message: '指定届次后返回该届次冻结的有效配置' });
  if (isManagement(req.account)) await assertBatchAccess(req.account, batchId);
  else if (req.account?.role === 'expert') {
    const own = await db.get('SELECT id FROM assign_task WHERE batch_id=? AND expert_id=? AND active_key IS NOT NULL LIMIT 1', [batchId, req.account.id]);
    if (!own) throw forbidden('无权访问该届次配置');
  } else throw forbidden('无权访问该届次配置');
  ok(res, { schema: await getBatchSchema(batchId) });
}));

/**
 * 版本探针（不需要登录，前端每 10 分钟与每次回到本页时问一次）。
 * 只回答"现在这一版是哪一版"，不回任何业务数据。
 */
r.get('/version', h(async (req, res) => ok(res, versionInfo())));

export default r;
