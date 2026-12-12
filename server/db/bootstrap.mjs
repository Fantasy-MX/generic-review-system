import { db } from './index.mjs';
import config from '../config.mjs';
import { newId, nowStr } from '../lib/util.mjs';
import { hashPassword } from '../lib/auth.mjs';
import { isUniqueClash } from '../lib/errors.mjs';
import { RETIRED_PARAM_KEYS, PARAM_DEFS, PARAM_PRESETS } from '../lib/params.mjs';
import { runDataMigrations } from './migrations.mjs';
import { ensureReviewTypes, bindUnboundBatches } from '../services/review-type.mjs';

/**
 * 出厂默认管理员口令：**只在本机（`NODE_ENV=local`）作为便利默认值存在**，
 * 文档与演示凭据都按它写。生产环境不接受它——见 ensureAdmin 里的拒绝分支。
 */
export const FACTORY_ADMIN_PWD = 'Admin@2026';

/**
 * 参数键升级：系统新增届次参数后，老库的 batch_param 里没有对应行，
 * 而业务代码坚持"未配置即报错"，因此启动时按预设值为每个届次补齐缺失键。
 * 只补不存在的键，绝不覆盖管理员已经改过的值。幂等。
 */
export async function syncMissingParams() {
  const batches = await db.all('SELECT id, level FROM batch');
  let added = 0;
  for (const b of batches) {
    const preset = PARAM_PRESETS[b.level] || PARAM_PRESETS['校级'];
    const have = new Set((await db.all('SELECT param_key FROM batch_param WHERE batch_id = ?', [b.id])).map(r => r.param_key));
    for (const def of PARAM_DEFS) {
      if (have.has(def.key) || preset[def.key] === undefined) continue;
      await db.run('INSERT INTO batch_param (id, batch_id, param_key, param_value, value_type, remark) VALUES (?,?,?,?,?,?)',
        [newId(), b.id, def.key, String(preset[def.key]), def.type === 'json' ? 'json' : def.type, def.hint || '']);
      added += 1;
    }
  }
  return { added, batches: batches.length };
}

/**
 * 结构就绪后清理历史届次参数：取消的设置项（评委数上下限、每位专家最多评审评审对象数、
 * 每个评审对象最少评委数）在 PARAM_DEFS 中已删除，但老库的 batch_param 里仍留有行，
 * 留着会让届次设置页与统计出现"看得见却写不进"的幽灵参数。幂等，可反复执行。
 */
export async function pruneRetiredParams() {
  let removed = 0;
  for (const key of RETIRED_PARAM_KEYS) {
    const r = await db.run('DELETE FROM batch_param WHERE param_key = ?', [key]);
    removed += Number(r?.changes ?? 0);
  }
  return { removed, keys: RETIRED_PARAM_KEYS.length };
}

/**
 * 首次运行引导：库中无管理员时自动建号，便于本地测试与云端部署后的首次登录。
 *
 * 初始口令一律**不回显**：口令出现在 stdout 就等于进了日志，而日志的留存、转发与
 * 平台采集面比数据库宽得多（等保二级 8.1.4.1/8.1.4.7 对鉴别信息的要求）。
 * 本机保留一个出厂默认（`Admin@2026`，文档里写明），生产环境**必须显式给
 * `ADMIN_INIT_PASSWORD`**——不给就不创建首个管理员并拒绝启动：
 * 用出厂口令上线的系统，账号名是公开的 `admin`，等于把登录页的一半答案写在了文档里。
 */
export async function ensureAdmin({ password, loginName = 'admin', name = '系统管理员' } = {}) {
  const row = await db.get("SELECT id FROM account WHERE role = 'admin' LIMIT 1");
  if (row) return { created: false, id: row.id };
  const fromEnv = String(process.env.ADMIN_INIT_PASSWORD || '').trim();
  const pwd = String(password ?? fromEnv ?? '').trim()
    || (config.env === 'local' ? FACTORY_ADMIN_PWD : '');
  if (!pwd) {
    return {
      created: false,
      refused: true,
      reason: '生产环境必须显式设置 ADMIN_INIT_PASSWORD 后再启动：不接受用出厂默认口令创建首个管理员账号（admin + 文档里公开的默认口令等于半条凭据）。'
        + '这个账号会被标成「需首次改密」；是否拦人不看这里，看 ENFORCE_PWD_CHANGE（默认不拦，只提醒）。',
    };
  }
  const id = newId();
  const { salt, hash } = hashPassword(pwd);
  /* 判据不是"口令从哪儿传进来的"，而是"用的还是不是出厂默认"：
     本机演示与四十多处回归都按 admin / Admin@2026 这套凭据跑，不该莫名多一道改密弹层；
     除此之外每一个口令（生产必填的那一份、调用方显式给的自定义口令）都必须首登换掉。
     生产环境即使把 ADMIN_INIT_PASSWORD 填成出厂值，这里照样要求改密。 */
  const force = pwd === FACTORY_ADMIN_PWD && config.env === 'local' ? 0 : 1;
  try {
    await db.run('INSERT INTO account (id, login_name, name, role, password_hash, password_salt, must_change_pwd, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [id, loginName, name, 'admin', hash, salt, force, 'active', nowStr()]);
    await db.run('INSERT INTO audit_log (id, actor_id, actor_role, action, object_type, object_id, object_label, detail_json, ip, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [newId(), id, 'admin', 'system.bootstrap', 'account', id, loginName, '{"note":"首次运行自动创建管理员账号"}', 'system', nowStr()]);
    return { created: true, id, login_name: loginName };
  } catch (e) {
    /* 多实例同时冷启动时，后到者会撞 login_name 唯一索引：这表示别的实例已经建好了，
       重新读一次并当作成功，不要让整个实例启动失败。 */
    if (!isUniqueClash(e, 'login_name')) throw e;
    const again = await db.get("SELECT id FROM account WHERE role = 'admin' LIMIT 1");
    if (again) return { created: false, id: again.id, login_name: loginName };
    throw e;
  }
}

/**
 * 一次性数据升级不在这里裸跑，改由登记表管理（见 db/migrations.mjs）：
 * 跑过的记一行，重启不会把管理员后来手工改的值再冲一遍，也不会靠人记"这条以后不用跑了"。
 */

/** 结构就绪后的一次性初始化 */
export async function bootstrap(opts) {
  const admin = await ensureAdmin(opts);
  /* 被拒绝时不再往下跑：数据升级与维护项都建立在"系统已经可用"的假设上，
     一个连管理员都没有的库不该被继续改造，启动方会直接退出 */
  if (admin.refused) return { admin, params_synced: [], retired_params: [], migrations: [], review_types: [], bound_batches: { bound: [], count: 0 } };
  const { applied } = await runDataMigrations();
  /* 数据迁移完成后才绑定类型：绑定逻辑依赖最终列结构；旧届次保持 legacy 且不补阶段。 */
  const review_types = await ensureReviewTypes();
  const bound_batches = await bindUnboundBatches();
  const params_synced = await syncMissingParams();     // 常驻幂等维护：新加的参数键按预设补齐
  const retired_params = await pruneRetiredParams();   // 常驻幂等维护：删掉已取消的参数行
  return { admin, params_synced, retired_params, migrations: applied, review_types, bound_batches };
}
