import crypto from 'node:crypto';
import config from '../config.mjs';

/**
 * 通知通道：站内信（已实现）+ 腾讯云短信（预留，配好环境变量即生效）。
 *
 * 为什么短信"预留"而不是先写死不做：
 * 教研科催评的现实通道是微信群 + 电话，系统里存了专家手机号却发不出去，
 * 等于把最有用的一个字段晾着。这里把腾讯云 SMS 的调用与签名**完整实现**，
 * 没配凭据时不发送、只在提醒计划上写明"短信通道未配置"，配好即生效——
 * 部署时不用改一行代码，也不用等到出事那天才发现通道是空的。
 *
 * 签名走腾讯云 TC3-HMAC-SHA256（官方 v3 签名），只用 node:crypto 与全局 fetch，
 * 不引 SDK：一个只有 POST 一个接口的调用，不值得背上一个几百 KB 的可选依赖。
 */

const SERVICE = 'sms';
const VERSION = '2021-01-11';
const ACTION = 'SendSms';

/** 凭据是否齐备——缺任何一项都算"未配置"，不做部分启用 */
export function smsConfigured() {
  const s = config.sms;
  return Boolean(s.secretId && s.secretKey && s.sdkAppId && s.signName && s.templateId && s.region);
}

/** 通道状态：界面与提醒计划的 note 都读这一份，避免"到底能不能发"各处猜 */
export function smsStatus() {
  const s = config.sms;
  if (!s.enabled) return { enabled: false, configured: false, reason: '短信通道已用 SMS_ENABLED=off 关闭' };
  if (smsConfigured()) return { enabled: true, configured: true, reason: '', sign_name: s.signName, endpoint: s.endpoint };
  const missing = [
    [!s.secretId, 'SMS_SECRET_ID'], [!s.secretKey, 'SMS_SECRET_KEY'], [!s.sdkAppId, 'SMS_SDK_APP_ID'],
    [!s.signName, 'SMS_SIGN_NAME'], [!s.templateId, 'SMS_TEMPLATE_ID'], [!s.region, 'SMS_REGION'],
  ].filter(([bad]) => bad).map(([, k]) => k);
  return { enabled: true, configured: false, reason: `短信通道未配置（缺 ${missing.join(' / ')}），提醒只发站内信` };
}

const sha256hex = d => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (key, d) => crypto.createHmac('sha256', key).update(d, 'utf8').digest();

/** TC3 签名：返回 Authorization 头值（算法本身与真实环境无关，可单独断言） */
export function tc3Authorization({ secretId, secretKey, host, payload, timestamp, region }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(payload)].join('\n');
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), credentialScope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac(secretKey, date);
  const kService = hmac(hmac(kDate, SERVICE), 'tc3_request');
  const signature = crypto.createHmac('sha256', kService).update(stringToSign).digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/**
 * 发一条催办短信。收件人手机号取 expert_profile.phone（建号时录入的那一份）。
 * 返回 { sent, skipped, failed, reason }——**任何失败都不抛**：短信发不出去不该让
 * 整轮提醒失败，站内信已经落了，管理员还能看到内容；失败原因如实写进 note。
 */
export async function sendSms({ expertIds, content }) {
  const st = smsStatus();
  if (!st.enabled) return { sent: 0, skipped: 0, failed: 0, reason: st.reason };
  if (!st.configured) return { sent: 0, skipped: Number(expertIds?.length || 0), failed: 0, reason: st.reason };
  const { db } = await import('../db/index.mjs');
  const ids = (expertIds || []).filter(Boolean);
  if (!ids.length) return { sent: 0, skipped: 0, failed: 0, reason: '' };
  const rows = await db.all(
    `SELECT ep.phone, a.name FROM expert_profile ep JOIN account a ON a.id = ep.account_id
      WHERE ep.account_id IN (${ids.map(() => '?').join(',')})`, ids);
  const phones = rows.map(r => String(r.phone || '').trim()).filter(Boolean);
  if (!phones.length) return { sent: 0, skipped: ids.length, failed: 0, reason: '名单里没有登记手机号，短信未发送' };

  const s = config.sms;
  const payload = JSON.stringify({
    PhoneNumberSet: phones, SmsSdkAppId: s.sdkAppId, SignName: s.signName,
    TemplateId: s.templateId, TemplateParamSet: [content.slice(0, 60)],
  });
  const host = new URL(s.endpoint).host;
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(s.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8', Host: host,
        'X-TC-Action': ACTION, 'X-TC-Version': VERSION, 'X-TC-Timestamp': String(timestamp), 'X-TC-Region': s.region,
        Authorization: tc3Authorization({ secretId: s.secretId, secretKey: s.secretKey, host, payload, timestamp, region: s.region }),
      },
      body: payload,
      signal: AbortSignal.timeout(8000),
    });
    const j = await res.json().catch(() => null);
    const okCode = String(j?.Response?.Error?.Code || j?.Response?.SmsSdkAppId || '');
    if (!res.ok || (j?.Response?.Error && !okCode.includes('Ok'))) {
      const msg = j?.Response?.Error?.Message || `HTTP ${res.status}`;
      return { sent: 0, skipped: 0, failed: phones.length, reason: `短信发送失败：${String(msg).slice(0, 120)}` };
    }
    return { sent: phones.length, skipped: 0, failed: 0, reason: '' };
  } catch (e) {
    return { sent: 0, skipped: 0, failed: phones.length, reason: `短信通道调用异常：${String(e.message || e).slice(0, 120)}` };
  }
}
