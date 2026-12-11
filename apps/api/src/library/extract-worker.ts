// F6: the extraction worker (Node worker thread; started by node-extractor.ts with memory limits and a timeout).
// Self-contained on purpose: it imports only the two parsers, so it runs both bundled (dist/extract-worker.js) and from
// source (Node type stripping). It never touches the network, the database or the file system: bytes in, text out.
import { parentPort, workerData } from 'node:worker_threads';
import { unzipSync } from 'fflate';
import { getDocumentProxy } from 'unpdf';

const MAX_PAGES = 500;
const MAX_XML_BYTES = 8 * 1024 * 1024;
type Out = { ok: true; text: string; pages: number | null } | { ok: false; code: 'encrypted' | 'unreadable' | 'no_text' | 'too_large' };

async function pdf(bytes: Uint8Array): Promise<Out> {
  let doc;
  try {
    // No font loading, no system fonts: text only. (This pdf.js build contains no eval or Function constructor at all;
    // a test checks that, test/f6-pdf-word.test.ts.)
    doc = await getDocumentProxy(bytes, { disableFontFace: true, useSystemFonts: false, stopAtErrors: false });
  } catch (error) {
    return { ok: false, code: (error as { name?: string })?.name === 'PasswordException' ? 'encrypted' : 'unreadable' };
  }
  if (doc.numPages > MAX_PAGES) return { ok: false, code: 'too_large' };
  const pages: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    let text = '';
    for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
      if (typeof item.str !== 'string') continue;
      text += item.str + (item.hasEOL ? '\n' : '');
    }
    // A page marker keeps every excerpt traceable to its page.
    pages.push(`[page ${n}]\n${text.trim()}`);
  }
  const body = pages.join('\n\n');
  return body.replace(/\[page \d+\]/g, '').trim() ? { ok: true, text: body, pages: doc.numPages } : { ok: false, code: 'no_text' };
}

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
  return text.trim() ? { ok: true, text, pages: null } : { ok: false, code: 'no_text' };
}

const { kind, bytes } = workerData as { kind: 'pdf' | 'docx'; bytes: Uint8Array };
(kind === 'pdf' ? pdf(bytes) : Promise.resolve(docx(bytes)))
  .then((out) => parentPort!.postMessage(out))
  .catch(() => parentPort!.postMessage({ ok: false, code: 'unreadable' } satisfies Out));
