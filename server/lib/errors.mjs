/** 统一错误对象：HTTP 状态 + 业务码 + 中文提示，前端按 code 做针对性提示 */
import { newId } from './util.mjs';
import { recordError } from './metrics.mjs';

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
export const badRequest = (message, extra) => new ApiError(400, 'BAD_REQUEST', message, extra);
export const unauthorized = (message = '请先登录') => new ApiError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = '无该操作权限') => new ApiError(403, 'FORBIDDEN', message);
export const notFound = (message = '记录不存在') => new ApiError(404, 'NOT_FOUND', message);
export const conflict = (message, extra) => new ApiError(409, 'CONFLICT', message, extra);

/** 断言式校验：条件不满足即抛出，避免层层 if/return */
export function assert(cond, message, factory = badRequest) {
  if (!cond) throw factory(message);
  return true;
}

export function assertAll(cond, message) { return assert(cond, message); }

/** 把校验错误集合转成可读提示 */
export function firstReason(list, fallback = '校验未通过') {
  const hit = (list || []).find(x => !x.ok);
  return hit ? `${hit.reason || fallback}（${hit.field}）` : fallback;
}

/**
 * 「唯一键撞了」的 SQLite 判定。
 * 两处要用，且处理方向相反，所以判得准比报错更重要：
 *  - 定时备份撞 `day_key`：那是另一台实例已经落过当天的备份，本实例应当**跳过**，不该记失败；
 *  - 材料版本撞 `UNIQUE(material_id, ver_no)`：那是两个上传同时读到同一个号，应当**重新取号再试一次**。
 * 这两处若把原始报错直接抛上去，管理员看到的是英文约束错误的 500，等于没说人话。
 * @param {string} [field] 只认撞到指定列的那次（避免把别的唯一键冲突误当成本处可重试）
 */
export function isUniqueClash(err, field) {
  const m = String(err?.message || err || '');
  if (!/UNIQUE constraint failed/i.test(m)) return false;
  return field ? new RegExp(field, 'i').test(m) : true;
}

export function handleError(err, req) {
  if (err instanceof ApiError) return { status: err.status, code: err.code, message: err.message, ...err.extra };
  /* 绝大多数 500 走的是这条路（路由内的 DB 错误、约束冲突、未预期异常），
     原先只回一句「服务器内部错误」没有编号——需求 §八 与接口清单都承诺"带编号"，
     管理员报障时拿不出编号，日志里那条 console.error 就对不上是哪一次请求。
     编号还必须**落到能查到的地方**：只打 stdout 时，随手 `node server/index.mjs` 起的服务
     没有输出重定向，用户报来的编号事后什么都对不上，承诺就成了假话。
     所以这里同时写内存环形缓冲与 logs/errors.log（有界、失败不再抛错），见 lib/metrics.mjs。 */
  const trace = newId().slice(0, 8);
  /* 只记 path 不记 query：预览票据在 ?t= 里，完整 originalUrl 会把可用的签名票据写进
     stdout 与 logs/errors.log，日志外泄即等于材料越权访问凭证外泄。 */
  const reqPath = String(req?.originalUrl || req?.path || '').split('?')[0];
  console.error(`[500 ${trace}] ${req?.method || ''} ${reqPath}`, err);
  recordError({ trace, method: req?.method, path: reqPath, status: 500,
    accountId: req?.account?.id, accountName: req?.account?.name, message: String(err?.message || err || '') });
  return { status: 500, code: 'INTERNAL', message: `系统处理出错（编号 ${trace}），本次操作未完成，请稍后重试或把这个编号告诉维护人员` };
}
