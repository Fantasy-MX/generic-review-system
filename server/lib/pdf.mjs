/**
 * 极简 PDF 生成（零依赖，单页 A4，Helvetica + 内容流）。
 * 仅用于演示材料与预览链路验证：真实材料由管理员上传原始 PDF/Word。
 * 中文在 PDF 基础 14 字体下无法直接渲染，故演示页以 ASCII 标注 + 说明文字为主。
 */
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

export function simplePdf({ title = 'Demo', lines = [], landscape = false }) {
  const w = landscape ? 842 : 595, h = landscape ? 842 : 842 * 0.707;
  const body = [];
  body.push(`BT /F1 20 Tf 60 ${(h - 80).toFixed(2)} Td (${esc(title)}) Tj ET`);
  lines.forEach((ln, i) => {
    const size = i === 0 ? 13 : 11;
    body.push(`BT /F1 ${size} Tf 60 ${(h - 130 - i * 22).toFixed(2)} Td (${esc(ln)}) Tj ET`);
  });
  body.push(`0.06 0.30 0.60 RG 2 w 50 ${(h - 100).toFixed(2)} m ${w - 50} ${(h - 100).toFixed(2)} l S`);
  const stream = body.join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  const parts = ['%PDF-1.4\n'];
  const offsets = [];
  let pos = Buffer.byteLength(parts[0], 'latin1');
  objs.forEach((o, i) => {
    offsets.push(pos);
    const chunk = `${i + 1} 0 obj\n${o}\nendobj\n`;
    parts.push(chunk);
    pos += Buffer.byteLength(chunk, 'latin1');
  });
  const xrefPos = pos;
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  parts.push(xref, `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return Buffer.from(parts.join(''), 'latin1');
}
