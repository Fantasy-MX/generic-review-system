import { Worker } from 'node:worker_threads';
import config from '../config.mjs';
import { ApiError } from '../lib/errors.mjs';

/**
 * 工作簿解析的唯一通道：放到有内存限额的 Worker 里跑。
 *
 * 为什么三条导入通道必须共用它：SheetJS 是同步解析，20MB 高压缩比的工作簿能在主线程
 * 占用数秒到数十秒——本服务是单连接串行模型，那段时间里**所有**专家的预览、评分、
 * 登录请求都在排队，极端情况直接 OOM。把解析挪进 Worker 并给行列/单元格上限与堆限额后，
 * 坏文件最多让这一个请求失败，不会拖垮整个系统。
 *
 * 同一时刻只放一个解析作业（xlsx 解析吃内存，两个并行就可能顶爆堆），第二个请求拿 429。
 *
 * @param {Buffer} buffer 上传的工作簿字节
 * @param {{maxRows:number,maxCols:number,maxCells:number}} limits 规模闸
 * @param {string} [preferSheet] 指定读取的 sheet 名（模板配置的 sheet_name），取不到时退回第一个
 * @param {object} [opts] { preferSheet 指定主 sheet 名; sheetNames 需要回传矩阵的 sheet; allSheets 回传全部 }
 */
let active = 0;
export async function parseWorkbookInWorker(buffer, limits, opts = {}) {
  const { preferSheet = null, sheetNames = [], allSheets = false } = opts;
  if (active >= 1) throw new ApiError(429, 'XLSX_PARSE_BUSY', '工作簿解析通道繁忙，请稍后重试');
  active++;
  let worker;
  try {
    worker = new Worker(new URL('../workers/xlsx-parse-worker.mjs', import.meta.url), {
      workerData: { buffer, preferSheet, sheetNames, allSheets, ...limits },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
    });
    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
      const timer = setTimeout(() => finish(reject, new Error('工作簿解析超时')), Math.max(5000, Number(config.upload.xlsxParseTimeoutMs) || 30000));
      timer.unref?.();
      worker.once('message', msg => { clearTimeout(timer); finish(msg?.error ? reject : resolve, msg?.error ? new Error(msg.error) : msg); });
      worker.once('error', err => { clearTimeout(timer); finish(reject, err); });
      worker.once('exit', code => { clearTimeout(timer); if (!settled) finish(reject, new Error(`工作簿解析进程异常退出（${code}）`)); });
    });
  } finally {
    active--;
    await worker?.terminate().catch(() => {});
  }
}

/** 与 config 对齐的默认规模闸（三条通道此前各写各的，有的根本没闸） */
export function xlsxLimits() {
  return {
    maxRows: Math.max(100, Number(config.upload.xlsxMaxRows) || 20000),
    maxCols: Math.max(32, Number(config.upload.xlsxMaxCols) || 512),
    maxCells: Math.max(1000, Number(config.upload.xlsxMaxCells) || 1000000),
  };
}
