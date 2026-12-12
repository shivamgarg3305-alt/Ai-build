// F6: the extraction worker (Node worker thread; started by node-extractor.ts with memory limits and a timeout).
// Self-contained on purpose: it imports only the parsers, so it runs both bundled (dist/extract-worker.js) and from
// source (Node type stripping). It never touches the network or the database: bytes in, text out. The only files it
// reads are the local OCR engine and its English language data (paths given by node-extractor.ts).
//
// OCR (images, and PDF pages that have no text layer) uses Tesseract compiled to WebAssembly (tesseract.js-core),
// driven directly in THIS thread (no further threads), with the language data from the @tesseract.js-data/eng package.
// Text read by OCR is marked as such, with Tesseract's own mean confidence, in the text itself; nothing is guessed:
// a page or image where nothing is recognised says so.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { extractImages, getDocumentProxy } from 'unpdf';

// No network from this thread, whatever a parser might try: the network APIs are removed before anything is parsed.
for (const name of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'] as const) {
  Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
}

const MAX_PAGES = 500;
const MAX_OCR_PAGES = 20;
const MAX_IMAGES_PER_PAGE = 4;
const MAX_XML_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
type Out = { ok: true; text: string; pages: number | null; ocr: boolean } | { ok: false; code: 'encrypted' | 'unreadable' | 'no_text' | 'too_large' | 'ocr_unavailable' };
type OcrPaths = { core: string; language: string } | null;

// ---- OCR ------------------------------------------------------------------------------------------------------------

interface Engine {
  encoded(bytes: Uint8Array): { text: string; confidence: number } | null;
  raw(data: Uint8Array, width: number, height: number): { text: string; confidence: number } | null;
}
let engine: Engine | null = null;
async function ocrEngine(paths: OcrPaths): Promise<Engine | null> {
  if (!paths) return null;
  if (engine) return engine;
  const core = createRequire(import.meta.url)(paths.core) as () => Promise<any>;
  const M = await core();
  M.FS.writeFile('/eng.traineddata', gunzipSync(readFileSync(paths.language)));
  const api = new M.TessBaseAPI();
  if (api.Init('/', 'eng') !== 0) return null;
  const read = () => {
    api.Recognize(null);
    const text = String(api.GetUTF8Text() ?? '');
    const confidence = Number(api.MeanTextConf()) || 0;
    api.Clear();
    return { text, confidence };
  };
  engine = {
    encoded(bytes) {
      const ptr = M._malloc(bytes.length);
      M.HEAPU8.set(bytes, ptr);
      const pix = M._pixReadMem(ptr, bytes.length);
      M._free(ptr);
      if (!pix) return null; // not a decodable image
      api.SetImage(pix);
      return read();
    },
    raw(data, width, height) {
      const bpp = data.length / (width * height);
      if (![1, 3, 4].includes(bpp)) return null;
      const ptr = M._malloc(data.length);
      M.HEAPU8.set(data, ptr);
      api.SetImage(ptr, width, height, bpp, width * bpp);
      const out = read();
      M._free(ptr);
      return out;
    },
  };
  return engine;
}

const marker = (where: string, r: { text: string; confidence: number }) =>
  r.text.trim() ? `[${where}, text read by OCR, confidence ${Math.round(r.confidence)}%]\n${r.text.trim()}` : `[${where}, no text found by OCR]`;

async function image(bytes: Uint8Array, paths: OcrPaths): Promise<Out> {
  if (!paths) return { ok: false, code: 'ocr_unavailable' };
  const ocr = await ocrEngine(paths);
  if (!ocr) return { ok: false, code: 'ocr_unavailable' };
  const r = ocr.encoded(bytes);
  if (!r) return { ok: false, code: 'unreadable' };
  if (!r.text.trim()) return { ok: false, code: 'no_text' };
  return { ok: true, text: marker('image', r), pages: null, ocr: true };
}

// ---- PDF ------------------------------------------------------------------------------------------------------------

async function pdf(bytes: Uint8Array, paths: OcrPaths): Promise<Out> {
  let doc;
  try {
    // No font loading, no system fonts; images above MAX_PIXELS are not decoded. (This pdf.js build contains no eval or
    // Function constructor at all; a test checks that, test/f6-pdf-word.test.ts.)
    doc = await getDocumentProxy(bytes, { disableFontFace: true, useSystemFonts: false, stopAtErrors: false, maxImageSize: MAX_PIXELS });
  } catch (error) {
    return { ok: false, code: (error as { name?: string })?.name === 'PasswordException' ? 'encrypted' : 'unreadable' };
  }
  if (doc.numPages > MAX_PAGES) return { ok: false, code: 'too_large' };
  const pages: string[] = [];
  let ocrPages = 0;
  let usedOcr = false;
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    let text = '';
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (typeof item.str !== 'string') continue;
      text += item.str + (item.hasEOL ? '\n' : '');
    }
    if (text.trim() || !paths) {
      // A page marker keeps every excerpt traceable to its page.
      pages.push(`[page ${n}]\n${text.trim()}`);
      continue;
    }
    // No text layer: a scanned page. Read its images by OCR, within the limits.
    if (ocrPages >= MAX_OCR_PAGES) {
      pages.push(`[page ${n}, not read: the OCR limit of ${MAX_OCR_PAGES} pages was reached]`);
      continue;
    }
    ocrPages++;
    const ocr = await ocrEngine(paths);
    const images = ocr ? (await extractImages(doc, n).catch(() => [])).slice(0, MAX_IMAGES_PER_PAGE) : [];
    const read = images
      .filter((im) => im.width * im.height <= MAX_PIXELS)
      .map((im) => ocr!.raw(new Uint8Array(im.data.buffer, im.data.byteOffset, im.data.byteLength), im.width, im.height))
      .filter((r): r is { text: string; confidence: number } => r !== null);
    const found = read.filter((r) => r.text.trim());
    if (found.length > 0) usedOcr = true;
    pages.push(
      found.length === 0
        ? `[page ${n}, no text found by OCR]`
        : found.map((r) => marker(`page ${n}`, r)).join('\n\n'),
    );
  }
  const body = pages.join('\n\n');
  const hasText = body.split('\n').some((l) => l.trim() && !/^\[page \d+[^\]]*\]$/.test(l.trim()));
  return hasText ? { ok: true, text: body, pages: doc.numPages, ocr: usedOcr } : { ok: false, code: 'no_text' };
}

// ---- Word -----------------------------------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });

function docx(bytes: Uint8Array): Out {
  let files: Record<string, Uint8Array>;
  try {
    // Only the main document part is inflated, and only if its declared size is within the limit (a zip bomb is
    // refused before inflation; the worker's memory limit stops one that lies about its size).
    let oversized = false;
    files = unzipSync(bytes, {
      filter: (f) => {
        if (f.name !== 'word/document.xml') return false;
        if (f.originalSize > MAX_XML_BYTES) oversized = true;
        return !oversized;
      },
    });
    if (oversized) return { ok: false, code: 'too_large' };
  } catch {
    return { ok: false, code: 'unreadable' };
  }
  const xml = files['word/document.xml'];
  if (!xml) return { ok: false, code: 'unreadable' };
  const source = new TextDecoder('utf-8', { fatal: false }).decode(xml);
  const paragraphs: string[] = [];
  for (const p of source.match(/<w:p[\s>][\s\S]*?<\/w:p>|<w:p\/>/g) ?? []) {
    let line = '';
    for (const tok of p.match(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>|<w:tab\/>|<w:br(?:\s[^>]*)?\/>|<w:cr\/>/g) ?? []) {
      if (tok.startsWith('<w:tab')) line += '\t';
      else if (tok.startsWith('<w:br') || tok.startsWith('<w:cr')) line += '\n';
      else line += decode(tok.replace(/^<w:t(?:\s[^>]*)?>/, '').replace(/<\/w:t>$/, ''));
    }
    paragraphs.push(line);
  }
  const text = paragraphs.join('\n');
  return text.trim() ? { ok: true, text, pages: null, ocr: false } : { ok: false, code: 'no_text' };
}

const { kind, bytes, ocr } = workerData as { kind: 'pdf' | 'docx' | 'png' | 'jpeg'; bytes: Uint8Array; ocr: OcrPaths };
const run = kind === 'pdf' ? pdf(bytes, ocr) : kind === 'docx' ? Promise.resolve(docx(bytes)) : image(bytes, ocr);
run.then((out) => parentPort!.postMessage(out)).catch(() => parentPort!.postMessage({ ok: false, code: 'unreadable' } satisfies Out));
