import { api } from './api.js';

/**
 * 口令策略的前端唯一入口。
 * 规则事实来源在服务端 server/lib/auth.mjs（checkPasswordPolicy），这里通过
 * GET /api/auth/pwd-policy 取回同一份描述用于即时校验与界面提示，
 * 避免"界面写 8 位、后端要 10 位""后端允许符号类、前端却拦下"这类口径打架。
 * 接口不可用时退回一份与后端同规则的本地副本，保证改密功能不被网络问题卡死。
 */
const FALLBACK = {
  min_len: 10,
  need_classes: 3,
  no_space: true,
  classes: [{ key: 'lower', label: '小写字母' }, { key: 'upper', label: '大写字母' },
    { key: 'digit', label: '数字' }, { key: 'symbol', label: '符号' }],
  summary: '至少 10 位，不得含空格，须包含小写字母、大写字母、数字、符号中的至少 3 类',
};

const CLASS_RE = { lower: /[a-z]/, upper: /[A-Z]/, digit: /[0-9]/, symbol: /[^A-Za-z0-9]/ };

let policy = FALLBACK;
let loading = null;

/** 取一次即缓存；失败也缓存兜底值，不阻塞界面渲染 */
export function loadPwdPolicy() {
  if (loading) return loading;
  loading = api.get('/api/auth/pwd-policy')
    .then(r => { if (r?.policy?.min_len) policy = { ...FALLBACK, ...r.policy }; return policy; })
    .catch(() => policy);
  return loading;
}

export function pwdPolicy() { return policy; }

/** 界面提示语（建号、重置、改密三处共用） */
export function pwdHintText(prefix = '') { return prefix + policy.summary; }

/**
 * 校验新密码；返回 '' 表示通过，否则返回中文原因。
 * 与后端 checkPasswordPolicy 同规则：长度、空格、字符类别数。
 */
export function validateNewPassword(np, { oldPassword = '', twice = undefined, label = '新密码' } = {}) {
  const s = String(np ?? '');
  if (!s) return `请输入${label}`;
  if (s.length < policy.min_len) return `${label}至少 ${policy.min_len} 位`;
  if (/\s/.test(s)) return `${label}不能包含空格`;
  const hit = (policy.classes || []).filter(c => (CLASS_RE[c.key] || new RegExp(c.label)).test(s));
  if (hit.length < policy.need_classes) {
    const names = (policy.classes || []).map(c => c.label).join('、');
    return `${label}需包含 ${names} 中的至少 ${policy.need_classes} 类（当前只有${hit.map(c => c.label).join('、') || '无'}）`;
  }
  if (oldPassword && s === oldPassword) return `${label}不得与原密码相同`;
  if (twice !== undefined && s !== twice) return '两次输入的新密码不一致';
  return '';
}
