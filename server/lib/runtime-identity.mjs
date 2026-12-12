/** 运行时实例身份：只返回路径指纹，不公开绝对路径；供回归链确认“脚本与实例指向同一份库和存储”。 */
import crypto from 'node:crypto';
import path from 'node:path';

export function pathFingerprint(value) {
  return crypto.createHash('sha256').update(path.resolve(String(value || ''))).digest('hex').slice(0, 16);
}

export function runtimeIdentity({ instanceId, dbFile, storageDir }) {
  return {
    instance_id: String(instanceId || ''),
    db_fingerprint: pathFingerprint(dbFile),
    storage_fingerprint: pathFingerprint(storageDir),
  };
}
