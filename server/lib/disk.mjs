/**
 * 磁盘水位。放在一个独立的小模块里，是因为"还剩多少空间"这件事原先在全系统没有任何一处读过：
 * 盘满时表现为备份失败、上传失败、审计兜底文件写不出去三个互不相关的报错，
 * 值班只能一台台机器去敲 `df -h`，而等保与运维要求的"能提前发现故障"就落在这几行上。
 *
 * 只读不判：取不到（平台不支持、路径不存在、权限不够）一律回 null，
 * 调用方**不许**把"读不到"当成"空间不足"去拒绝干活——那会让本机与测试环境全体红，
 * 而真正该拦的是"这份备份明明装不下"。
 */
import fsp from 'node:fs/promises';

const GB = 1024 * 1024 * 1024;

/** 某个路径所在分区的容量与可用空间；不可用时返回 null */
export async function diskUsage(target) {
  try {
    if (typeof fsp.statfs !== 'function') return null;
    const s = await fsp.statfs(String(target || '.'));
    const bsize = Number(s.bsize) || 0;
    const blocks = Number(s.blocks) || 0;
    const avail = Number(s.bavail) || 0;          // bavail 是"非 root 实际能写的量"，比 bfree 更保守
    if (bsize <= 0 || blocks <= 0) return null;
    const total = blocks * bsize;
    return {
      path: String(target || '.'),
      total_bytes: total,
      free_bytes: avail * bsize,
      used_pct: total > 0 ? Math.round(((total - avail * bsize) / total) * 1000) / 10 : null,
    };
  } catch { return null; }
}

/**
 * 装不装得下这份备份。留一成余量：备份是"先写临时名再改名"，改名本身不占空间，
 * 但同一时刻还可能有审计兜底、上传暂存在写；一成是成本与误报之间的取值，不做成配置项。
 */
export function fits(disk, neededBytes) {
  if (!disk) return { ok: true, reason: '' };                  // 读不到就不拦（见文件头）
  const need = Math.max(0, Number(neededBytes) || 0);
  const room = need + Math.ceil(need * 0.1);
  return disk.free_bytes >= room
    ? { ok: true, reason: '' }
    : { ok: false, reason: `所在分区剩余约 ${(disk.free_bytes / GB).toFixed(2)}GB，放不下这份备份（预计 ${(need / GB).toFixed(2)}GB，含一成余量）`, needed_bytes: room };
}

/** 低水位告警阈值：空间还够写完这一份，但已经薄了，该有人被提醒 */
export function lowWatermark(disk, minFreeGb) {
  if (!disk || !(minFreeGb > 0)) return null;
  const floor = minFreeGb * GB;
  if (disk.free_bytes >= floor) return null;
  return { free_gb: Math.round((disk.free_bytes / GB) * 100) / 100, floor_gb: minFreeGb,
    message: `磁盘剩余仅 ${(disk.free_bytes / GB).toFixed(2)}GB（提醒线 ${minFreeGb}GB），请清理备份仓或扩容` };
}

export const GB_UNIT = GB;
