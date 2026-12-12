import { db } from '../db/index.mjs';
import { j, newId, nowStr, js } from '../lib/util.mjs';

/**
 * 回避校验。分配时强制调用，冲突即拦截（需求：分配时强制回避校验）。
 * 判定依据由强到弱：
 *   A 专家是该评审对象的完成人（工号或姓名命中）
 *   B 专家所在单位是该评审对象的完成单位 / 推荐单位
 *   C 专家登记的"回避单位"名单命中该评审对象任一单位
 *   D 该评审对象在专家的显式回避评审对象清单中
 */
const norm = s => String(s || '').replace(/\s|（）|\(|\)|,|，|、/g, '').toLowerCase();
const hit = (list, target) => (list || []).some(x => {
  const a = norm(x), b = norm(target);
  return a && b && (a === b || a.includes(b) || b.includes(a));
});

/** 单个评审对象的单位名单与完成人名单（回避判定的"评审对象侧"依据） */
export async function projectUnits(projectId) {
  const proj = await db.get('SELECT recommend_unit, member_units FROM project WHERE id = ?', [projectId]);
  const members = await db.all('SELECT name, staff_no, work_unit FROM project_member WHERE project_id = ?', [projectId]);
  const units = await db.all('SELECT name FROM project_unit WHERE project_id = ?', [projectId]);
  const set = new Set();
  for (const v of [proj?.recommend_unit, ...(units || []).map(u => u.name)]) if (v) set.add(v);
  for (const raw of String(proj?.member_units || '').split(/、|,|，|;|；|\n/)) if (raw.trim()) set.add(raw.trim());
  return {
    units: [...set],
    members: (members || []).map(m => ({ name: m.name, staffNo: m.staff_no, unit: m.work_unit })),
  };
}

/** 专家的回避侧档案：账号 + 专家信息（单位、回避单位、显式回避评审对象） */
async function expertSide(expertAccountId) {
  const expert = await db.get('SELECT id, name, login_name FROM account WHERE id = ?', [expertAccountId]);
  const ep = await db.get('SELECT org_name, avoid_orgs, avoid_projects FROM expert_profile WHERE account_id = ?', [expertAccountId]);
  return { id: expertAccountId, expert, ep };
}

/** 纯判定：不查库、不写留痕，便于派发前校验一次性批量比较（评审对象数 × 评委数） */
export function evaluateAvoidance({ units, members }, side, projectId) {
  const { expert, ep } = side;
  const reasons = [];

  const myNo = expert?.login_name || '';
  const me = (members || []).find(m => (myNo && norm(m.staffNo) && norm(m.staffNo) === norm(myNo)) ||
    (expert?.name && m.name && norm(m.name) === norm(expert.name)));
  if (me) reasons.push({ type: 'A', level: 'block', reason: `该评审对象的完成人之一「${me.name}」与专家为同一人` });

  if (ep?.org_name && hit(units, ep.org_name)) reasons.push({ type: 'B', level: 'block', reason: `专家所在单位「${ep.org_name}」是该评审对象的完成/推荐单位` });

  const avoidOrgs = j(ep?.avoid_orgs, []);
  for (const org of avoidOrgs) if (hit(units, org)) reasons.push({ type: 'C', level: 'block', reason: `命中专家回避单位「${org}」` });

  const avoidProjects = j(ep?.avoid_projects, []);
  if (avoidProjects.includes(projectId)) reasons.push({ type: 'D', level: 'block', reason: '该评审对象在专家显式回避清单中' });

  return { passed: reasons.length === 0, reasons };
}

export async function checkAvoidance(projectId, expertAccountId, { log = true } = {}) {
  const result = evaluateAvoidance(await projectUnits(projectId), await expertSide(expertAccountId), projectId);
  if (log) {
    await db.run(
      'INSERT INTO avoid_check_log (id, batch_id, project_id, expert_id, passed, reasons, checked_at) VALUES (?,?,?,?,?,?,?)',
      [newId(), (await db.get('SELECT batch_id FROM project WHERE id = ?', [projectId]))?.batch_id || null,
        projectId, expertAccountId, result.passed ? 0 : 1, js(result.reasons), nowStr()]);
  }
  return result;
}

/**
 * 批量预取：把「这批评审对象 × 这批专家」要用的数据**按范围一次读齐**（需求 §5.7：热点读不得随数据量线性放大）。
 * 原先是 `for (id of ids) await projectUnits(id)` —— 每项评审对象 3 条 SQL、每位专家 2 条，
 * 200 项 × 15 位就是 600+ 条串行查询，而派发前校验是评审对象页顶部**常显**的接口，
 * SQLite 单连接下这些查询还会把同批其它请求一起排在后面。
 * 现在固定 5 条查询（三张评审对象侧表 + 两张专家侧表，按 id 分片 IN），内存里再分组。
 */
const IN_CHUNK = 400;      // 单条 IN 的占位符数上限：兼容 SQLite 老版本的 999 限制
const chunk = arr => { const out = []; for (let i = 0; i < arr.length; i += IN_CHUNK) out.push(arr.slice(i, i + IN_CHUNK)); return out; };
const groupBy = (rows, key) => { const m = new Map(); for (const r of rows) { if (!m.has(r[key])) m.set(r[key], []); m.get(r[key]).push(r); } return m; };

export async function loadAvoidanceContext(projectIds, expertIds) {
  const ctx = { projects: new Map(), sides: new Map() };
  const pids = [...new Set((projectIds || []).filter(Boolean))];
  const eids = [...new Set((expertIds || []).filter(Boolean))];
  for (const part of chunk(pids)) {
    const ph = part.map(() => '?').join(', ');
    const projs = await db.all(`SELECT id, recommend_unit, member_units FROM project WHERE id IN (${ph})`, part);
    const members = groupBy(await db.all(`SELECT project_id, name, staff_no, work_unit FROM project_member WHERE project_id IN (${ph}) ORDER BY project_id, ordinal`, part), 'project_id');
    const units = groupBy(await db.all(`SELECT project_id, name FROM project_unit WHERE project_id IN (${ph}) ORDER BY project_id, ordinal`, part), 'project_id');
    for (const p of projs) {
      const set = new Set();
      if (p.recommend_unit) set.add(p.recommend_unit);
      for (const u of units.get(p.id) || []) if (u.name) set.add(u.name);
      for (const raw of String(p.member_units || '').split(/、|,|，|;|；|\n/)) if (raw.trim()) set.add(raw.trim());
      ctx.projects.set(p.id, {
        units: [...set],
        members: (members.get(p.id) || []).map(m => ({ name: m.name, staffNo: m.staff_no, unit: m.work_unit })),
      });
    }
  }
  for (const part of chunk(eids)) {
    const ph = part.map(() => '?').join(', ');
    const accs = groupBy(await db.all(`SELECT id, name, login_name FROM account WHERE id IN (${ph})`, part), 'id');
    const profs = groupBy(await db.all(`SELECT account_id, org_name, avoid_orgs, avoid_projects FROM expert_profile WHERE account_id IN (${ph})`, part), 'account_id');
    for (const id of part) ctx.sides.set(id, { id, expert: (accs.get(id) || [])[0] || null, ep: (profs.get(id) || [])[0] || null });
  }
  return ctx;
}

/** 用预取上下文判定一对（不写留痕）；上下文缺项时自动补查 */
export async function checkAvoidanceWith(ctx, projectId, expertAccountId) {
  const units = ctx?.projects.get(projectId) || await projectUnits(projectId);
  const side = ctx?.sides.get(expertAccountId) || await expertSide(expertAccountId);
  return evaluateAvoidance(units, side, projectId);
}

/** 批量：给出候选专家集合，返回可分配 / 需回避两组 */
export async function filterCandidates(projectId, expertIds) {
  const allow = [], deny = [];
  for (const id of expertIds) {
    const r = await checkAvoidance(projectId, id);
    (r.passed ? allow : deny).push({ expertId: id, reasons: r.reasons });
  }
  return { allow, deny };
}
