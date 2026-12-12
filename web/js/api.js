/** 网络层：统一 JSON、错误提示、请求幂等 ID、文件下载 */
const base = '';

export function rid() {
  return (crypto.randomUUID ? crypto.randomUUID() : 'r' + Date.now() + Math.random().toString(16).slice(2));
}

export class ApiError extends Error {
  constructor(message, { status, error, ...extra } = {}) {
    super(message);
    this.status = status; this.code = error; this.extra = extra;
  }
}

async function request(path, { method = 'GET', body, headers = {}, idempotent = false, raw = false } = {}) {
  const opt = { method, credentials: 'same-origin', headers: { ...headers } };
  if (idempotent && !opt.headers['X-Request-Id']) opt.headers['X-Request-Id'] = rid();
  if (body instanceof FormData) opt.body = body;
  else if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(base + path, opt);
  /* M-11：业务接口 401 说明会话已失效（过期/顶号/停用）。只抛错不收敛本地身份的话，
     界面会一直显示旧账号的数据并反复报错；由 app.js 统一清身份回登录页。 */
  if (res.status === 401 && !/^\/api\/auth\/(login|me)\b/.test(path)) {
    try { window.dispatchEvent(new CustomEvent('grs:unauthorized')); } catch { /* 非浏览器环境 */ }
  }
  if (raw) return res;
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    if (!res.ok) throw new ApiError(`服务暂时不可用（${res.status}），请稍后重试`, { status: res.status });
    return res.text();
  }
  const data = await res.json();
  if (!res.ok) throw new ApiError(data.message || '请求失败', { status: res.status, error: data.error, ...data });
  return data;
}

/* 查询串过滤只有一处口径：空值/undefined/null 不进 URL，但 0 与 false 必须保留
   （N-07 交叉审查：早先 download 用 truthy 过滤，会把 page=0、开关型参数静默丢掉）。 */
const qsOf = q => (q ? '?' + new URLSearchParams(Object.fromEntries(
  Object.entries(q).filter(([, v]) => v !== undefined && v !== '' && v !== null))) : '');

export const api = {
  get: (p, q) => request(p + qsOf(q)),
  post: (p, body, opt) => request(p, { method: 'POST', body, ...opt }),
  put: (p, body, opt) => request(p, { method: 'PUT', body, ...opt }),
  patch: (p, body) => request(p, { method: 'PATCH', body }),
  del: (p, body, opt) => request(p, { method: 'DELETE', body, ...opt }),
  /* 第三个参数可传 { headers: { 'X-Request-Id': 同一个号 } }：
     一次用户动作在网络结果未知后重试时复用原号，服务端才能按幂等回放而不是当成第二次提交。 */
  idem: (p, body, opt) => request(p, { method: 'POST', body, idempotent: true, ...opt }),
  form: (p, fd) => request(p, { method: 'POST', body: fd }),
  /** 触发浏览器下载（导出中心） */
  async download(p, q) {
    const url = base + p + qsOf(q);
    const res = await fetch(url, { credentials: 'same-origin' });
    if (res.status === 401) {
      try { window.dispatchEvent(new CustomEvent('grs:unauthorized')); } catch { /* 非浏览器环境 */ }
    }
    if (!res.ok) {
      let msg = `导出失败（${res.status}）`;
      try { msg = (await res.json()).message || msg; } catch { /* 非 JSON */ }
      throw new ApiError(msg, { status: res.status });
    }
    const cd = res.headers.get('content-disposition') || '';
    const star = /filename\*=UTF-8''([^;]+)/.exec(cd);
    const plain = /filename="([^"]+)"/.exec(cd);
    let name = 'export.xlsx';
    if (star) {
      /* 畸形 filename*（残缺的 % 转义）会让 decodeURIComponent 抛 URIError，
         不能因为一个文件名就把已经下好的文件整个丢掉：退回 filename= 或固定名。 */
      try { name = decodeURIComponent(star[1]); }
      catch { name = plain ? plain[1] : 'export.xlsx'; }
    } else if (plain) name = plain[1];
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    return name;
  },
};
