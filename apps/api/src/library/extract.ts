// F6: text extraction from PDF and Word (.docx) files for the knowledge library (docs/LIBRARY.md).
//
// The app core only knows this interface (ARCHITECTURE.md principle 2). The Node entry provides an implementation that
// parses in a separate worker thread with memory and time limits (node-extractor.ts); where none is provided (the
// Cloudflare Worker entry), PDF and Word imports are refused. Extracted text is UNTRUSTED imported content: it goes
// through exactly the same checks, parts, screening and permissions as an imported text file.

export type ExtractKind = 'pdf' | 'docx' | 'png' | 'jpeg';
export const IMAGE_KINDS: readonly ExtractKind[] = ['png', 'jpeg'];
export type ExtractFailure = 'encrypted' | 'unreadable' | 'no_text' | 'timeout' | 'too_large' | 'busy' | 'ocr_unavailable';
/** `ocr`: some of the text was read by OCR from an image or a scanned page (labelled in the text itself). */
export type ExtractResult = { ok: true; text: string; pages: number | null; ocr: boolean } | { ok: false; code: ExtractFailure };

export interface DocumentExtractor {
  extract(kind: ExtractKind, bytes: Uint8Array): Promise<ExtractResult>;
}

/** Original files are kept encrypted; an encrypted value is at most 1 MiB, and base64 of 768 KiB is exactly 1 MiB. */
export const ORIGINAL_MAX_BYTES = 768 * 1024;

export const ORIGINAL_TYPES = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png',
  jpeg: 'image/jpeg',
} as const satisfies Record<ExtractKind, string>;

/**
 * Image limits, checked from the file header BEFORE anything is decoded. OCR runs in WebAssembly, whose memory is not
 * counted by the worker's JS heap limit, so the pixel count is what bounds it (a small file can declare a huge image).
 */
export const IMAGE_MAX_SIDE = 10_000;
export const IMAGE_MAX_PIXELS = 16_000_000;

/** Width and height from a PNG (IHDR) or JPEG (SOFn) header, or null when the header cannot be read. */
export function imageDimensions(kind: 'png' | 'jpeg', bytes: Uint8Array): { width: number; height: number } | null {
  const u32 = (i: number) => ((bytes[i]! << 24) >>> 0) + (bytes[i + 1]! << 16) + (bytes[i + 2]! << 8) + bytes[i + 3]!;
  if (kind === 'png') {
    if (bytes.length < 24 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
    return { width: u32(16), height: u32(20) };
  }
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
    const length = (bytes[i + 2]! << 8) + bytes[i + 3]!;
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[i + 5]! << 8) + bytes[i + 6]!, width: (bytes[i + 7]! << 8) + bytes[i + 8]! };
    }
    i += 2 + length;
  }
  return null;
}
export type OriginalType = (typeof ORIGINAL_TYPES)[ExtractKind];

/** The file's kind from its name and its first bytes; both must agree. Null: not a PDF or .docx file. */
export function sniffKind(fileName: string, bytes: Uint8Array): ExtractKind | null {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const starts = (sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (ext === 'pdf' && starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf'; // %PDF-
  if (ext === 'docx' && starts([0x50, 0x4b, 0x03, 0x04])) return 'docx'; // PK.. (a ZIP container)
  if (ext === 'png' && starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if ((ext === 'jpg' || ext === 'jpeg') && starts([0xff, 0xd8, 0xff])) return 'jpeg';
  return null;
}

/**
 * Extracted text made storable: line ends unified, form feeds and other control characters (which the text check
 * refuses) turned into spaces, trailing spaces removed, runs of blank lines limited to one. Words are never altered.
 */
export function normaliseExtracted(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
