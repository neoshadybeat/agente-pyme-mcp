// Minimal PDF writer: plain text pages in Helvetica, no dependencies.
// Enough for a readable quote; a real project would use a template engine.

const PAGE_LINES = 58;

// WinAnsiEncoding covers Spanish accents (Latin-1) plus the euro sign at 0x80.
function encode(text: string): number[] {
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === "€") bytes.push(0x80);
    else if (ch === "—" || ch === "–") bytes.push(0x2d);
    else if (code === 0x202f || code === 0xa0) bytes.push(0x20); // narrow/no-break spaces from toLocaleString
    else if (code >= 0x20 && code <= 0xff) {
      if (ch === "(" || ch === ")" || ch === "\\") bytes.push(0x5c);
      bytes.push(code);
    } else bytes.push(0x3f); // "?" for anything the font cannot show
  }
  return bytes;
}

export function textPdf(lines: string[]): Buffer {
  const pages: string[][] = [];
  for (let i = 0; i < Math.max(lines.length, 1); i += PAGE_LINES) pages.push(lines.slice(i, i + PAGE_LINES));

  // Objects: 1 catalog, 2 pages, 3 font, then a page + content stream per page.
  const objects: Buffer[] = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  objects.push(Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"));
  objects.push(Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`, "latin1"));
  objects.push(Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "latin1"));
  pages.forEach((pageLines, i) => {
    const contentRef = 5 + i * 2;
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentRef} 0 R >>`, "latin1"));
    const body: number[] = [...Buffer.from("BT /F1 10 Tf 13 TL 50 800 Td\n", "latin1")];
    for (const line of pageLines) body.push(0x28, ...encode(line), ...Buffer.from(") Tj T*\n", "latin1"));
    body.push(...Buffer.from("ET", "latin1"));
    const stream = Buffer.from(body);
    objects.push(Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1")]));
  });

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let size = chunks[0]!.length;
  objects.forEach((obj, i) => {
    offsets.push(size);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), obj, Buffer.from("\nendobj\n", "latin1")]);
    chunks.push(chunk);
    size += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)].join("");
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${size}\n%%EOF\n`, "latin1"));
  return Buffer.concat(chunks);
}
