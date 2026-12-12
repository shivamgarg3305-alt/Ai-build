// Synthetic PDF and Word (.docx) files for the F6 tests, built in memory: no real documents, no external tools.
import { deflateSync } from 'node:zlib';
import { strToU8, zipSync } from 'fflate';

const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);

/** A minimal, valid PDF: one page per entry, each line drawn as text in Helvetica. An empty page has no text. */
export function makePdf(pages: string[][]): Uint8Array {
  const objects: string[] = [];
  const pageIds: number[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  let next = 4;
  for (const lines of pages) {
    const pageId = next++;
    const contentId = next++;
    pageIds.push(pageId);
    const stream = lines.length === 0 ? '' : `BT /F1 12 Tf 72 720 Td 16 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  }
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return latin1(out);
}

const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A minimal .docx: one paragraph per entry (a tab inside a paragraph is kept as a tab). */
export function makeDocx(paragraphs: string[], options: { documentXml?: string } = {}): Uint8Array {
  const body = paragraphs
    .map((p) => `<w:p><w:r>${p.split('\t').map((t, i) => `${i > 0 ? '<w:tab/>' : ''}<w:t xml:space="preserve">${xmlEsc(t)}</w:t>`).join('')}</w:r></w:p>`)
    .join('');
  const documentXml = options.documentXml ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  return zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    'word/document.xml': strToU8(documentXml),
  });
}

// ---- F6 OCR: images and scanned PDFs ---------------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const be32 = (n: number) => Uint8Array.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};
const chunk = (type: string, data: Uint8Array) => cat(be32(data.length), latin1(type), data, be32(crc32(cat(latin1(type), data))));
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A plain greyscale PNG of one shade (white by default): a valid image with nothing to read. */
export function makePlainPng(width: number, height: number, shade = 255): Uint8Array {
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) raw.fill(shade, y * (width + 1) + 1, (y + 1) * (width + 1));
  const ihdr = cat(be32(width), be32(height), Uint8Array.from([8, 0, 0, 0, 0]));
  return cat(PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(deflateSync(raw))), chunk('IEND', new Uint8Array()));
}

/** A PNG whose header declares a huge image (a decompression bomb shape); its data is not a real image. */
export function makeHugeHeaderPng(width: number, height: number): Uint8Array {
  return cat(PNG_SIGNATURE, chunk('IHDR', cat(be32(width), be32(height), Uint8Array.from([8, 2, 0, 0, 0]))), chunk('IDAT', Uint8Array.from([1, 2, 3])));
}

/** A PDF whose pages are either text (drawn in Helvetica) or a scanned JPEG image (no text layer). */
export function makeMixedPdf(pages: Array<{ text: string[] } | { jpeg: Uint8Array; width: number; height: number }>): Uint8Array {
  const objects: Uint8Array[] = [];
  const pageIds: number[] = [];
  let next = 4;
  objects[1] = latin1('<< /Type /Catalog /Pages 2 0 R >>');
  objects[3] = latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const p of pages) {
    const pageId = next++;
    const contentId = next++;
    pageIds.push(pageId);
    if ('text' in p) {
      const stream = `BT /F1 12 Tf 72 720 Td 16 TL ${p.text.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
      objects[pageId] = latin1(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
      objects[contentId] = latin1(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    } else {
      const imageId = next++;
      const stream = `q ${p.width} 0 0 ${p.height} 0 0 cm /Im1 Do Q`;
      objects[pageId] = latin1(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.width} ${p.height}] /Resources << /XObject << /Im1 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
      objects[contentId] = latin1(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
      objects[imageId] = cat(latin1(`<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`), p.jpeg, latin1('\nendstream'));
    }
  }
  objects[2] = latin1(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  const parts: Uint8Array[] = [latin1('%PDF-1.4\n')];
  let length = parts[0]!.length;
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = length;
    const block = cat(latin1(`${id} 0 obj\n`), objects[id]!, latin1('\nendobj\n'));
    parts.push(block);
    length += block.length;
  }
  parts.push(latin1(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  return cat(...parts);
}
