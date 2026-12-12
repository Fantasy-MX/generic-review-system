import { Router } from 'express';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { h, ok, pageOf, like, idempotent } from '../lib/http.mjs';
import { requireSuperAdmin, hashPasswordAsync, genPassword, sealPassword, unsealPassword, checkPasswordPolicy, invalidateAccountCache } from '../lib/auth.mjs';
import { newId, nowStr, clean, js, j, normTime } from '../lib/util.mjs';
import { badRequest, notFound, conflict, assert, isUniqueClash } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { demoteIfNoActiveTasks } from '../services/grouping.mjs';

const r = Router();
const admin = requireSuperAdmin();

/**
 * 初始口令"不得与已有专家相同"的判据。
 *
 * 能参与比对的只有仍留存可回看副本（pwd_enc）的账号：专家自改口令后副本会被清空，
 * 系统连管理员都不再持有那份明文，也就无从比对——这是"可回看"本身的边界，不是漏做。
 * 真正会制造重复的是"同一个人给多个账号指定同一个口令"，建号入口已不接受手工指定；
 * 随机口令之间再按这份集合兜一层，同一批里也靠同一个 Set 去重。
 *
 * @param {string|null} exceptAccountId 重置自己口令时排除本账号（否则"改成原来的口令"会被自己挡住）
 *
 * 规模假设：每次建号/重置都把仍在库的 `pwd_enc` 全量解密一遍。账号量在**数百以内**时可忽略
 * （当前演示库 6 个账号，目标规模几十至几百位专家）；若将来到数千级，再改成缓存摘要或哈希索引，
 * 不要在这之前为它加复杂度。
 */
const initialPasswordsInUse = async (exceptAccountId = null) => {
  const rows = exceptAccountId
    ? await db.all('SELECT pwd_enc FROM account WHERE pwd_enc IS NOT NULL AND id <> ?', [exceptAccountId])
    : await db.all('SELECT pwd_enc FROM account WHERE pwd_enc IS NOT NULL');
  const set = new Set();
  for (const row of rows) {
    const p = unsealPassword(row.pwd_enc);
    if (p) set.add(p);
  }
  return set;
};

/** 取一个未被占用的随机口令，并登记进 used（同一批建号内也不会重复） */
function takeUniquePassword(used) {
  for (let i = 0; i < 100; i++) {
    const pwd = genPassword();
    if (!used.has(pwd)) { used.add(pwd); return pwd; }
  }
  throw badRequest('初始口令生成失败（连续 100 次与已有口令重复），请重试');
}

/** 单条与批量两条建号通道共用同一句拒绝语：一处响亮、一处静默，会让调用方以为指定生效了 */
const MANUAL_PASSWORD_DENIED = '初始密码由系统按复杂度规则随机生成，不接受手工指定';

/* ==================== 口令状态的唯一判据（第 16 项） ====================
 * 界面原先只拿到 `must_change_pwd` 一个布尔，于是"本人从没换过初始口令"与"换过、但按
 * 口令有效期制度已经到期"在专家名单上是同一句「需首次改密」。管理员看见的是一件事，
 * 要办的其实是两件：前者是催本人首登改一次，后者是按制度重发口令。
 *
 * 判据只写在这一处，随 `/api/experts` 列表与 `/api/experts/:id/credential` 下发 `pwd_state`，
 * 界面按状态取文案，**不许自己算**（免得两边各判一套，出现"界面说过期、接口说没到期"）。
 */
export const PWD_STATE = { ok: 'ok', neverChanged: 'never_changed', expired: 'expired' };

/**
 * @param acc 至少含 `must_change_pwd`、`created_at`、`pwd_updated_at`、`pwd_sealed`（= 库里 pwd_enc 是否非空）
 * @returns {'ok'|'never_changed'|'expired'}
 *
 * 三条口径，逐条都是有据的行为而不是措辞：
 *  ① **系统仍持有可解副本（`pwd_sealed`）一律记 `never_changed`**，这一条排在最前。
 *     本人自改口令会立即清空 `pwd_enc`（见 `auth.routes.mjs` 的改密接口），所以
 *     "仍可回看"⇔"从未自改"，与界面图例「仍是管理员建号或重置时发出的那份口令」是同一件事。
 *     它也挡住"手工指定口令重置"那一行：那条分支为了"可直接使用"把 `must_change_pwd` 置 0，
 *     若按标记为假就报 `ok`，名单上看不出这些人还在用管理员发的口令，只有逐个点「查看密码」才发现。
 *  ② 没有可回看副本、但标记为真且"本人一次都没换过"记 `never_changed`：`pwd_updated_at` 仍为空、
 *     或等于建号时刻（建号时两个时间戳同批写入）。适用于密钥轮换后解不开的旧副本等情形。
 *  ③ 其余（换过、现在被有效期判下来要重换）记 `expired`；标记为假且无副本（如管理员账号）记 `ok`。
 */
export function pwdStateOf(acc) {
  /* 可回看的副本 = 仍是系统发出的那份口令；它比 must_change_pwd 更能说明"本人有没有换过"。 */
  if (acc?.pwd_sealed) return PWD_STATE.neverChanged;
  const flagged = acc?.must_change_pwd === true || Number(acc?.must_change_pwd || 0) > 0;
  if (!flagged) return PWD_STATE.ok;
  const upd = normTime(acc.pwd_updated_at);
  const neverTouched = !upd || upd === normTime(acc.created_at);
  return neverTouched ? PWD_STATE.neverChanged : PWD_STATE.expired;
}

/** 随列表一起下发的口径说明：界面据此把文案写如实（到期到底拦不拦人，判据在配置里，不在界面猜） */
const pwdPolicyNote = () => ({
  max_age_days: config.auth.pwdMaxAgeDays,
  enforce_change: !!config.auth.enforcePwdChange,
});

/** 列表与凭据接口共用的行装配：多带的判定用列（pwd_sealed / 删除判据）不外漏给界面 */
const shapeRow = row => {
  const { pwd_sealed: sealed, ever_submitted: everSubmitted, ...x } = row;
  const submitted = Number(everSubmitted || 0) > 0;
  return {
    ...x, avoid_orgs: j(x.avoid_orgs, []), pwd_state: pwdStateOf({ ...x, pwd_sealed: sealed }),
    /* 删除口径：只要**真实提交过评分**（含历史版与已撤回）就只能停用；只派过任务、只存过草稿的可以删。
       列表用 review_sheet.submit_count 判断（有 expert_id 索引，且撤回不会把它清零），
       DELETE 时再按 review_submission 实时复核一次。 */
    deletable: !submitted,
    delete_block: submitted ? '已提交过评分（含历史与已撤回），只能停用' : '',
  };
};

/** 专家列表（含本届次负载与任务分布） */
r.get('/', admin, h(async (req, res) => {
  const { page, size, offset } = pageOf(req, 50);
  const kw = clean(req.query.kw, 50);
  const batchId = clean(req.query.batch_id, 32);
  const where = ["a.role = 'expert'"];
  const args = [];
  if (kw) { where.push("(a.name LIKE ? ESCAPE '!' OR a.login_name LIKE ? ESCAPE '!' OR ep.org_name LIKE ? ESCAPE '!')"); args.push(like(kw), like(kw), like(kw)); }
  if (req.query.discipline) { where.push('ep.discipline = ?'); args.push(req.query.discipline); }
  if (req.query.status) { where.push('a.status = ?'); args.push(req.query.status); }
  const base = `FROM account a LEFT JOIN expert_profile ep ON ep.account_id = a.id WHERE ${where.join(' AND ')}`;
  const total = (await db.get(`SELECT COUNT(*) AS c ${base}`, args))?.c || 0;
  /* 列表排序白名单：字段值不拼接用户输入，分页与排序组合由服务端统一处理。 */
  const SORT_COLS = {
    name: 'a.name', login_name: 'a.login_name', org_name: 'ep.org_name', discipline: 'ep.discipline',
    title: 'ep.title', status: 'a.status', created_at: 'a.created_at', last_login_at: 'a.last_login_at',
    task_count: 'task_count', submitted_count: 'submitted_count', recheck_count: 'recheck_count',
  };
  const sortKey = SORT_COLS[String(req.query.sort || '')] ? String(req.query.sort) : 'created_at';
  const sortDir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const orderSql = `${SORT_COLS[sortKey]} ${sortDir}, a.id ${sortDir}`;
  const rows = await db.all(
    `SELECT a.id, a.login_name, a.name, a.status, a.must_change_pwd, a.last_login_at, a.created_at, a.pwd_updated_at,
            (a.pwd_enc IS NOT NULL) AS pwd_sealed,
            ep.org_name, ep.discipline, ep.title, ep.phone, ep.email, ep.avoid_orgs,
            (SELECT COUNT(*) FROM assign_task t WHERE t.expert_id = a.id AND t.active_key IS NOT NULL ${batchId ? 'AND t.batch_id = ?' : ''}) AS task_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.expert_id = a.id AND t.active_key IS NOT NULL AND t.status IN ('submitted','resubmitted') ${batchId ? 'AND t.batch_id = ?' : ''}) AS submitted_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.expert_id = a.id AND t.active_key IS NOT NULL AND t.status = 'needs_recheck' ${batchId ? 'AND t.batch_id = ?' : ''}) AS recheck_count,
            (SELECT COUNT(*) FROM review_sheet s WHERE s.expert_id = a.id AND s.submit_count > 0) AS ever_submitted,
            /* 全局未完成任务数：停用闸门（POST /:id/status）判的就是这个不带届次过滤的数。
               列表只给"本届次 task_count"，选了届次后会出现"界面显示 0 未完成、不给勾强制停用，
               提交却报 409 让勾强制停用"的死路，所以两个口径都要下发。 */
            (SELECT COUNT(*) FROM assign_task t WHERE t.expert_id = a.id AND t.active_key IS NOT NULL
               AND t.status IN ('pending','in_progress','needs_recheck')) AS open_count
     ${base} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
    batchId ? [batchId, batchId, batchId, ...args, size, offset] : [...args, size, offset]);
  /* 只下发密文列的存在性（pwd_sealed），不下发 pwd_enc 本身：可解的初始口令副本不该跟着列表走一遍网络 */
  ok(res, { experts: rows.map(shapeRow), total, page, size, pwd_policy: pwdPolicyNote() });
}));

r.get('/disciplines', admin, h(async (req, res) => {
  ok(res, { disciplines: (await db.all("SELECT DISTINCT discipline FROM expert_profile WHERE discipline IS NOT NULL AND discipline <> '' ORDER BY discipline")).map(x => x.discipline) });
}));

/**
 * 事务内撞 login_name 唯一键 → 中文 409。
 * 事务外的"先查后写"只负责给友好文案，挡不住并发：两个请求同时查到不重名，
 * 后一个会在 INSERT 上撞裸 UNIQUE，不转换的话管理员看到的是带编号的 500（英文约束原文）。
 */
function loginClash(e, login) {
  return isUniqueClash(e, 'login_name') ? conflict(`登录账号「${login}」已存在`) : e;
}

/** 新建专家账号：管理员建号，不开放注册（需求）。初始口令由系统按复杂度生成并留存可查看 */
r.post('/', admin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const b = req.body || {};
    const login = clean(b.login_name, 64);
    assert(login.length >= 3, '登录账号至少 3 位');
    assert(clean(b.name), '请填写专家姓名');
    const dup = await db.get('SELECT id FROM account WHERE login_name = ?', [login]);
    if (dup) throw conflict(`登录账号「${login}」已存在`);

    /* 初始口令只由系统随机生成：允许手工指定就无法保证"每个账号的初始口令随机且互不相同"，
       也会让"可查看的初始口令"退化成管理员自己的备忘，而不是系统发出的凭据。 */
    assert(!clean(b.password, 64), MANUAL_PASSWORD_DENIED);
    const initial = takeUniquePassword(await initialPasswordsInUse());
    const { salt, hash } = await hashPasswordAsync(initial);
    const accId = newId(), profId = newId();
    try {
      await db.tx(async t => {
        await t.run('INSERT INTO account (id, login_name, name, role, password_hash, password_salt, pwd_enc, must_change_pwd, status, created_at, pwd_updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [accId, login, clean(b.name, 64), 'expert', hash, salt, sealPassword(initial), 1, 'active', nowStr(), nowStr()]);
        await t.run('INSERT INTO expert_profile (id, account_id, org_name, discipline, title, phone, email, avoid_orgs, avoid_projects, remark, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          [profId, accId, clean(b.org_name, 200) || null, clean(b.discipline, 100) || null, clean(b.title, 100) || null,
            clean(b.phone, 32) || null, clean(b.email, 128) || null, js([...new Set((b.avoid_orgs || []).map(x => clean(x, 200)).filter(Boolean))]), '[]', clean(b.remark, 500) || null, nowStr()]);
      });
    } catch (e) { throw loginClash(e, login); }
    await audit(req, { action: 'expert.create', objectType: 'account', objectId: accId, objectLabel: b.name, batchId: b.batch_id || null, detail: { login_name: login, source: 'system_generated' } });
    return { id: accId, profile_id: profId, login_name: login, initial_password: initial, viewable: true,
      notice: '系统已按复杂度规则生成初始密码，可随时在本页「查看密码」中再次取得' };
  });
  ok(res, out);
}));

/** 批量建号（整体进 `idempotent()`：一次重放会重复建 N 个号，每条口令都变了，管理员手里那份对不上） */
const batchCreateExperts = async (req) => {
  const list = Array.isArray(req.body?.experts) ? req.body.experts : [];
  assert(list.length, '未收到专家列表');
  const created = [], failed = [];
  /* 整批共用一份"已占用口令"集合：既避开库里现存的初始口令，也保证本批 N 个人之间互不相同 */
  const used = await initialPasswordsInUse();
  for (const e of list) {
    try {
      const login = clean(e.login_name, 64);
      if (!login || !clean(e.name)) throw badRequest('缺少登录账号或姓名');
      /* 与单条通道同一句拒绝语：批量里静默忽略，调用方会拿着自己指定、实际已作废的口令去发人 */
      if (clean(e.password, 64)) throw badRequest(MANUAL_PASSWORD_DENIED);
      if (await db.get('SELECT id FROM account WHERE login_name = ?', [login])) throw conflict(`${login} 已存在`);
      const initial = takeUniquePassword(used);
      const { salt, hash } = await hashPasswordAsync(initial);
      const accId = newId();
      try {
        await db.tx(async t => {
          await t.run('INSERT INTO account (id, login_name, name, role, password_hash, password_salt, pwd_enc, must_change_pwd, status, created_at, pwd_updated_at) VALUES (?,?,?,?,?,?,?,1,?,?,?)',
            [accId, login, clean(e.name, 64), 'expert', hash, salt, sealPassword(initial), 'active', nowStr(), nowStr()]);
          await t.run('INSERT INTO expert_profile (id, account_id, org_name, discipline, avoid_orgs, avoid_projects, created_at) VALUES (?,?,?,?,?,?,?)',
            [newId(), accId, clean(e.org_name, 200) || null, clean(e.discipline, 100) || null, js((e.avoid_orgs || []).map(x => clean(x, 200)).filter(Boolean)), '[]', nowStr()]);
        });
      } catch (err) { throw loginClash(err, login); }
      created.push({ id: accId, login_name: login, name: e.name, initial_password: initial });
    } catch (err) { failed.push({ login_name: e.login_name || '', error: err.message }); }
  }
  await audit(req, { action: 'expert.batch_create', objectType: 'account', detail: { created: created.length, failed: failed.length } });
  return { created, failed };
};
r.post('/batch', admin, h(async (req, res) => ok(res, await idempotent(req, () => batchCreateExperts(req)))));

r.patch('/:id', admin, h(async (req, res) => {
  const acc = await db.get("SELECT * FROM account WHERE id = ? AND role = 'expert'", [req.params.id]);
  if (!acc) throw notFound('专家不存在');
  const b = req.body || {};
  if (b.name !== undefined) await db.run('UPDATE account SET name = ?, updated_at = ? WHERE id = ?', [clean(b.name, 64), nowStr(), acc.id]);
  const prof = await db.get('SELECT * FROM expert_profile WHERE account_id = ?', [acc.id]);
  const fields = ['org_name', 'discipline', 'title', 'phone', 'email', 'remark'];
  const sets = [], args = [];
  for (const f of fields) if (b[f] !== undefined) { sets.push(`${f} = ?`); args.push(clean(b[f], 500) || null); }
  if (b.avoid_orgs !== undefined) { sets.push('avoid_orgs = ?'); args.push(js([...new Set((b.avoid_orgs || []).map(x => clean(x, 200)).filter(Boolean))])); }
  if (b.avoid_projects !== undefined) { sets.push('avoid_projects = ?'); args.push(js([...new Set((b.avoid_projects || []).map(x => clean(x, 32)).filter(Boolean))])); }
  if (!prof && sets.length) await db.run('INSERT INTO expert_profile (id, account_id, created_at) VALUES (?,?,?)', [newId(), acc.id, nowStr()]);
  if (sets.length) { sets.push('updated_at = ?'); args.push(nowStr(), acc.id); await db.run(`UPDATE expert_profile SET ${sets.join(', ')} WHERE account_id = ?`, args); }
  invalidateAccountCache(acc.id);        // 姓名等展示字段变了就作废缓存，避免界面与鉴权读到旧值
  await audit(req, { action: 'expert.update', objectType: 'account', objectId: acc.id, objectLabel: acc.name, detail: { fields: Object.keys(b) } });
  ok(res);
}));

const setExpertStatus = async (req) => {
  const to = String(req.body?.status || '');
  assert(['active', 'disabled'].includes(to), 'status 只能是 active 或 disabled');
  const acc = await db.get("SELECT * FROM account WHERE id = ? AND role = 'expert'", [req.params.id]);
  if (!acc) throw notFound('专家不存在');
  if (to === 'disabled') {
    const open = await db.get("SELECT COUNT(*) AS c FROM assign_task WHERE expert_id = ? AND active_key IS NOT NULL AND status IN ('pending','in_progress','needs_recheck')", [acc.id]);
    assert(open?.c === 0 || req.body.force === true, `该专家尚有 ${open.c} 项未完成评审，停用会阻塞汇总；确认影响范围后才能强制停用`, conflict);
  }
  await db.run('UPDATE account SET status = ?, updated_at = ? WHERE id = ?', [to, nowStr(), acc.id]);
  /* 停用要当场生效：身份缓存与材料查看权缓存立即作废，不能让被停用的账号在 TTL 内继续读材料 */
  invalidateAccountCache(acc.id);
  await audit(req, { action: 'expert.status', objectType: 'account', objectId: acc.id, objectLabel: acc.name, detail: { to } });
  return { status: to };
};
r.post('/:id/status', admin, h(async (req, res) => ok(res, await idempotent(req, () => setExpertStatus(req)))));

/** 重置密码：默认按复杂度规则重新生成，结果始终回传给管理员并留存可查看 */
const resetExpertPassword = async (req) => {
  const acc = await db.get("SELECT * FROM account WHERE id = ? AND role = 'expert'", [req.params.id]);
  if (!acc) throw notFound('专家不存在');
  const given = clean(req.body?.password, 64);
  const used = await initialPasswordsInUse(acc.id);
  if (given) {
    const why = checkPasswordPolicy(given);
    if (why) throw badRequest(`指定密码不符合复杂度要求：${why}`);
    assert(!used.has(given), '该口令已被其他专家使用，请换一个');
  }
  const pwd = given || takeUniquePassword(used);
  const { salt, hash } = await hashPasswordAsync(pwd);
  /* H3：pwd_updated_at 即会话票据里的口令版本，重置必须更新——这样该专家此前签发的
     会话在验签后被 currentAccount 比对判为过期，立即要求重新登录，不等 TTL 到期。 */
  await db.run('UPDATE account SET password_hash = ?, password_salt = ?, pwd_enc = ?, must_change_pwd = ?, failed_count = 0, locked_until = NULL, pwd_updated_at = ?, updated_at = ? WHERE id = ?',
    [hash, salt, sealPassword(pwd), given ? 0 : 1, nowStr(), nowStr(), acc.id]);
  invalidateAccountCache(acc.id);        // 重置口令后 must_change_pwd 变真，缓存必须作废否则界面还显示"已改密"
  await audit(req, { action: 'expert.reset_password', objectType: 'account', objectId: acc.id, objectLabel: acc.name, detail: { source: given ? 'admin_assigned' : 'system_generated' } });
  /* 这条尤其要吃请求号：不包的话一次重放就是**再生成一个新口令**，管理员抄走的第一份当场失效，
     而界面看着像"重试成功"——只有回放首次结果才能让"复制的那份"与"库里那份"是同一个。 */
  return { initial_password: pwd, viewable: true };
};
r.post('/:id/reset-password', admin, h(async (req, res) => ok(res, await idempotent(req, () => resetExpertPassword(req)))));

/** 查看专家登录账号与初始口令（管理员可反复查看；专家自行改密后不再可解） */
r.get('/:id/credential', admin, h(async (req, res) => {
  const acc = await db.get("SELECT id, login_name, name, status, must_change_pwd, pwd_enc, pwd_updated_at, last_login_at, created_at FROM account WHERE id = ? AND role = 'expert'", [req.params.id]);
  if (!acc) throw notFound('专家不存在');
  const password = unsealPassword(acc.pwd_enc);
  /* 「解不开」有两种完全不同的原因，必须分开说：本人自改会把 pwd_enc 清空；
     而密钥换过（AUTH_SECRET 变了）时 pwd_enc 还在、只是解不开——过去一律说成
     "已自行修改过密码"，会把环境/密钥问题误导成人已改密，管理员只能逐个重置。 */
  const sealed = !!acc.pwd_enc;
  await audit(req, { action: 'expert.view_credential', objectType: 'account', objectId: acc.id, objectLabel: acc.name, detail: { revealed: !!password } });
  ok(res, {
    credential: {
      id: acc.id, login_name: acc.login_name, name: acc.name, status: acc.status,
      must_change_pwd: !!acc.must_change_pwd, pwd_state: pwdStateOf({ ...acc, pwd_sealed: sealed }),
      pwd_updated_at: acc.pwd_updated_at, last_login_at: acc.last_login_at,
      password, password_visible: !!password,
      note: password ? '该口令为管理员建号或重置时生成的初始口令；专家自行修改密码后将不再可查看。'
        : sealed
          ? '系统仍保留该专家的初始口令副本，但当前实例的加密密钥与建号时不一致（通常是 AUTH_SECRET 被更换），无法解密；请用「重置密码」重新生成一份。'
          : '该专家已自行修改过密码，系统无法再查看；如需接管请使用「重置密码」。',
    },
    pwd_policy: pwdPolicyNote(),
  });
}));

/* ==================== 删除专家（仅限从未真实提交过评分） ====================
 * 口径（2026-11-27 调整）：只要该专家**真实提交过评分**（review_submission 任意状态，
 * 含历史版与已撤回）就只能停用；只被派过任务、只存过草稿的账号可以删除——
 * 删除会连带移除其未提交的任务、草稿、名单关系与系统痕迹，但不会丢掉任何已交的分数。
 * 闸门必须在事务内复核（并发派发刚落的任务不能被级联静默清掉），
 * 事务内同时检查"任务所属届次是否已锁定汇总"，避免删除改变已锁定的排名依据。
 */
async function expertUsage(dbo, id) {
  const row = await dbo.get(
    `SELECT (SELECT COUNT(*) FROM assign_task WHERE expert_id = ?) AS tasks,
            (SELECT COUNT(*) FROM review_sheet WHERE expert_id = ?) AS sheets,
            (SELECT COUNT(*) FROM review_submission WHERE expert_id = ?) AS submissions,
            (SELECT COUNT(*) FROM avoid_check_log WHERE expert_id = ?) AS avoid_checks,
            (SELECT COUNT(*) FROM summary_snapshot s WHERE s.locked = 1
               AND s.batch_id IN (SELECT DISTINCT batch_id FROM assign_task WHERE expert_id = ?)) AS locked_batches`,
    [id, id, id, id, id]);
  return {
    tasks: Number(row?.tasks || 0), sheets: Number(row?.sheets || 0),
    submissions: Number(row?.submissions || 0), avoid_checks: Number(row?.avoid_checks || 0),
    locked_batches: Number(row?.locked_batches || 0),
  };
}

const deleteExpert = async (req) => {
  const acc = await db.get("SELECT id, name, login_name, status FROM account WHERE id = ? AND role = 'expert'", [req.params.id]);
  if (!acc) throw notFound('专家不存在');

  const out = await db.tx(async t => {
    /* E-04：使用闸放进事务。SQLite 的 BEGIN IMMEDIATE 独占写，
       并发的派发与评分提交必须等本事务结束，避免任务被级联静默清掉。 */
    const live = await t.get("SELECT id, name, login_name FROM account WHERE id = ? AND role = 'expert'", [acc.id]);
    if (!live) throw notFound('专家不存在');
    const use = await expertUsage(t, live.id);
    if (use.submissions > 0) {
      throw conflict(`该专家已提交过 ${use.submissions} 份评分（含历史与已撤回），属于已产生评审结果，只能停用不能删除`, { usage: use });
    }
    if (use.locked_batches > 0) {
      throw conflict('该专家的任务所属届次已锁定汇总，请先解锁重算再删除，否则会改变已锁定的排名依据', { usage: use });
    }
    /* 已"接受不补派"的缺口里写着管理员当时的决策理由，随账号删除前先抄进本次留痕（E-05）。 */
    const accepted = await t.all(
      "SELECT project_id, accept_note FROM assign_gap WHERE expert_id = ? AND status = 'accepted' AND accept_note IS NOT NULL AND accept_note <> ''", [live.id]);
    const projectIds = (await t.all('SELECT DISTINCT project_id FROM assign_task WHERE expert_id = ?', [live.id])).map(x => x.project_id);

    /* 未提交过评分：任务（含已替换的历史任务）与草稿随账号移除；评分单经 FK 级联删除。
       项目若因此不再有生效任务，从「评审中」退回「已分组」。 */
    await t.run('DELETE FROM assign_task WHERE expert_id = ?', [live.id]);
    await t.run('DELETE FROM assign_gap WHERE expert_id = ?', [live.id]);
    await t.run('DELETE FROM reminder WHERE expert_id = ?', [live.id]);
    await t.run('DELETE FROM avoid_check_log WHERE expert_id = ?', [live.id]);
    await t.run('DELETE FROM group_expert WHERE expert_id = ?', [live.id]);
    await t.run('DELETE FROM expert_profile WHERE account_id = ?', [live.id]);
    const demoted = await demoteIfNoActiveTasks(t, projectIds, `评委「${live.name}」账号已删除，未提交的任务一并移除`);
    const del = await t.run("DELETE FROM account WHERE id = ? AND role = 'expert'", [live.id]);
    if (!Number(del?.changes || 0)) throw conflict('该专家刚被其他操作删除，请刷新后重试');
    return { use, demoted, accepted };
  });

  invalidateAccountCache(acc.id);
  await audit(req, {
    action: 'expert.delete', objectType: 'account', objectId: acc.id, objectLabel: acc.name,
    detail: {
      login_name: acc.login_name, usage: out.use, demoted_projects: out.demoted.length,
      accepted_gap_notes: out.accepted.map(x => ({ project_id: x.project_id, note: x.accept_note })),
    },
  });
  return { deleted: true, id: acc.id, name: acc.name, removed_tasks: out.use.tasks, removed_drafts: out.use.sheets, demoted_projects: out.demoted.length };
};
r.delete('/:id', admin, h(async (req, res) => ok(res, await idempotent(req, () => deleteExpert(req)))));

export default r;
