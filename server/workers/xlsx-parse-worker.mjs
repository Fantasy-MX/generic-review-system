import { parentPort, workerData } from 'node:worker_threads';
import * as XLSX from 'xlsx';

try {
  const wb = XLSX.read(workerData.buffer, {
    type: 'buffer', sheetRows: workerData.maxRows, cellStyles: false, cellHTML: false,
  });
  // preferSheet：按配置模板导入要用模板指定的 sheet，不是"取第一个"
  const sheetName = (workerData.preferSheet && wb.SheetNames.includes(workerData.preferSheet))
    ? workerData.preferSheet : wb.SheetNames[0];
  if (!sheetName) throw new Error('工作簿中没有可读取的 sheet');
  const ws = wb.Sheets[sheetName];
  let dimensions = null;
  if (ws?.['!ref']) {
    const range = XLSX.utils.decode_range(ws['!ref']);
    dimensions = { rowCount: range.e.r - range.s.r + 1, colCount: range.e.c - range.s.c + 1 };
    if (dimensions.rowCount > workerData.maxRows || dimensions.colCount > workerData.maxCols
      || dimensions.rowCount * dimensions.colCount > workerData.maxCells) {
      throw new Error(`工作簿规模超限：${dimensions.rowCount} 行 × ${dimensions.colCount} 列`);
    }
  }
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
  /* 多 sheet 一次取回：「建组·评委·派发」这种模板本身就有三张 sheet，
     若只回单张，调用方要再起一次 Worker 或退回主线程解析（后者正是被消掉的坑）。 */
  const wanted = workerData.allSheets ? wb.SheetNames.slice() : (workerData.sheetNames || []).filter(n => wb.SheetNames.includes(n));
  const sheets = {};
  for (const n of wanted) {
    const ws2 = wb.Sheets[n];
    if (ws2?.['!ref']) {
      const r2 = XLSX.utils.decode_range(ws2['!ref']);
      const rows2 = r2.e.r - r2.s.r + 1, cols2 = r2.e.c - r2.s.c + 1;
      if (rows2 > workerData.maxRows || cols2 > workerData.maxCols || rows2 * cols2 > workerData.maxCells) {
        throw new Error(`工作表「${n}」规模超限：${rows2} 行 × ${cols2} 列`);
      }
    }
    sheets[n] = XLSX.utils.sheet_to_json(ws2, { header: 1, raw: true, defval: '', blankrows: false });
  }
  parentPort.postMessage({ sheetName, sheetNames: wb.SheetNames, matrix, dimensions, sheets });
} catch (e) {
  parentPort.postMessage({ error: String(e?.message || e) });
}
