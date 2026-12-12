import fs from 'node:fs';
import path from 'node:path';
import config from '../config.mjs';

/**
 * 备份计划默认值与环境能力。
 *
 * 默认值只在这里定义一份（可由环境变量覆盖），界面与接口都从这里取——
 * "数值不写死"这条约定到这里同样成立：`BACKUP_KEEP` / `BACKUP_AT_TIME` 决定初值，
 * 真正生效的值存在 backup_plan 表里，管理员在界面上改完，下一次触发时间立刻按新值算。
 */
export const BACKUP_PLAN_DEFAULTS = {
  enabled: config.backup.enabled,
  at_time: config.backup.atTime,
  keep: config.backup.keep,
  include_materials: config.backup.includeMaterials,
};

export const isOn = v => v === true || v === 1 || v === '1' || v === 'true';

/** 路径可能还没建出来（备份仓首次使用时才 mkdir），逐级往上找到存在的祖先 */
const nearestExisting = p => {
  let x = path.resolve(String(p || '.'));
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(x)) return x;
    const up = path.dirname(x);
    if (up === x) return x;
    x = up;
  }
  return x;
};

/**
 * 两个路径是否在同一磁盘/分区。一键回退要把当前库文件**改名**进隔离区，
 * 跨分区改名在 POSIX 与 Windows 上都是 EXDEV——做到一半才失败的话，
 * 库文件已经不在原位了。所以这件事必须在动手之前问清楚。
 * Windows 下 libuv 用卷号填 st_dev，POSIX 下就是真正的设备号，两边都能分辨；
 * 问不出来（权限等）时按"同盘"处理，不把能力无缘无故收紧。
 */
export const sameVolume = (a, b) => {
  try { return fs.statSync(nearestExisting(a)).dev === fs.statSync(nearestExisting(b)).dev; }
  catch { return true; }
};

/**
 * 能不能自动回退，取决于三件具体的事，而不是"本地/云上"这种含糊说法：
 *   ① 备份仓：对象仓没有"原子换目录"，中途失败会留下半个新半个旧，因此不提供整份自动回退。
 *   ② 库文件与隔离区必须同盘：跨盘 rename 必然 EXDEV（见 sameVolume）。
 *   ③ 材料能不能一起回去还要看材料存储：对象存储上的材料覆盖不是原子的，
 *      所以只有"本地文件存储 + 文件仓"才把材料一并自动还原。
 */
export async function backupCapability() {
  const { openBackupStore } = await import('../lib/backup-store.mjs');
  const store = await openBackupStore();
  const fsStore = store.kind === 'fs';
  const sameVol = sameVolume(config.db.file, config.backup.dir);
  return {
    db_driver: 'sqlite',
    storage_driver: config.storage.driver,
    backup_store: store.kind,
    backup_location: store.location,
    db_file: path.resolve(config.db.file),
    data_backup: true,
    materials_backup: true,
    same_volume: sameVol,
    auto_restore: fsStore && sameVol,
    auto_restore_materials: fsStore && sameVol && config.storage.driver === 'local',
    /* 取回指引。**需求方 2026-10-20 定**：备份件"拿离这台机器"走 SSH，系统不做整包下载接口——
       含材料的整份是 GB 级，走现在的打包路径会把内存打满（那是性能清单里的未做项），
       而"每周取一份走"这件事本来就有 scp 一条命令就够的成熟做法。
       界面与文档都从这里取这一句，不在两处各写一遍命令（写死路径的命令行散到文档里就一定会过期）。 */
    fetch_hint: fsStore
      ? `这份在服务器上的目录是 ${config.backup.dir}/<备份号>。取回到本地：scp -r <服务器用户>@<服务器地址>:${config.backup.dir}/<备份号> ./`
      : `备份落在对象存储前缀 ${store.location || `${config.backup.objectPrefix}/`} 下，用云的命令行工具按 ${config.backup.objectPrefix}/<备份号>/ 整前缀取回。`,
    /* 材料目录的单独保护口径：默认不进每日备份，所以必须说清"材料的备份这件事归谁" */
    materials_note: config.storage.driver === 'local'
      ? `评审材料目录：${config.storage.dir}。默认不进每日备份：材料是 PDF、体积大头，与库同盘时天天整份复制会把盘写满，而盘满会让写库、上传、备份同时失败`
        + '。材料请用平台级快照，或对这一目录单独同步：'
        + `rsync -a <服务器用户>@<服务器地址>:${config.storage.dir} ./`
      : '材料在对象存储上，请按桶的版本控制与跨区复制策略保护；每日备份默认不含材料。',
    alternative: !fsStore
      ? '备份仓在对象存储上时不提供整份自动回退，可下载该份的数据库快照与材料，按清单逐个还原。'
      : !sameVol
        ? `一键回退需要把当前库文件挪进备份仓的隔离区，而数据库（${path.dirname(path.resolve(config.db.file))}）与备份仓（${config.backup.dir}）不在同一磁盘/分区，跨盘移动做不到一半再退回来。`
          + '请把 BACKUP_DIR 指到与 DB_FILE 同一分区（或反过来），改完重启即可用一键回退；急需还原时先取走恢复包按清单在库外执行。'
        : '材料存储与备份仓不是同一种存储时只自动回退数据库，材料请按清单逐个覆盖回原存储键。',
  };
}

export function describeCapability(cap) {
  if (cap.auto_restore) {
    return cap.auto_restore_materials
      ? '本环境支持一键回退：回退前自动生成一份「回退前快照」，任何一步失败都退回到它。'
      : `本环境支持数据库一键回退，材料不参与自动还原。${cap.alternative}`;
  }
  return `本环境不支持自动回退（数据库 ${cap.db_driver} · 备份仓 ${cap.backup_store}）。${cap.alternative}`;
}

/**
 * 解析"每日几点几分"。写坏的时刻一律判为"没有可用时刻"，不做任何猜测。
 * 为什么单独收口：`new Date(y, m, d, 25, 99)` 不会报错，它会**顺延到另一天的另一个钟点**——
 * 环境变量把 `BACKUP_AT_TIME` 写成 `25:00` 或 `03:75` 时，界面显示"每日 25:00"、
 * 实际备份发生在别的时候，而管理员以为凌晨已经备过了。
 */
export function parseAtTime(v) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '').trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** 下一次定时触发的绝对时刻（本地时间）。计划停用或时刻不成形时返回 null */
export function nextRunAt(plan, now = new Date()) {
  if (!plan || !isOn(plan.enabled)) return null;
  const at = parseAtTime(plan.at_time);
  if (!at) return null;
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), at.hour, at.minute, 0, 0);
  if (next.getTime() > now.getTime()) return next;
  next.setDate(next.getDate() + 1);
  return next;
}

/** 把 Date 换成本地日历日串（定时幂等键 day_key 用它，不用 UTC——UTC 会让凌晨的备份记到前一天） */
export const dayKeyOf = d => [
  d.getFullYear(),
  String(d.getMonth() + 1).padStart(2, '0'),
  String(d.getDate()).padStart(2, '0'),
].join('-');
