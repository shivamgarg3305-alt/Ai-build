// F6: the Node implementation of DocumentExtractor. Each file is parsed in a fresh worker thread with a memory limit
// and a hard time limit (the thread is terminated, so a hostile file cannot stall or exhaust the API process). One
// extraction runs at a time; a second concurrent request is refused as busy (retry). Node-only: never imported by the
// app core, only by the Node entry (node.ts) and tests.
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DocumentExtractor, ExtractKind, ExtractResult } from './extract';

/** The local OCR engine and its English data, from the installed packages (never downloaded). Null: OCR unavailable. */
export function localOcrPaths(): { core: string; language: string } | null {
  try {
    const require = createRequire(import.meta.url);
    return {
      core: require.resolve('tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
      language: join(dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int', 'eng.traineddata.gz'),
    };
  } catch {
    return null;
  }
}

export interface NodeExtractorOptions {
  /** The worker script: dist/extract-worker.js when bundled, src/library/extract-worker.ts from source. */
  workerUrl: URL;
  timeoutMs?: number;
  maxOldGenerationSizeMb?: number;
  /** The OCR engine and language data; default: the installed packages. null: no OCR (scans and images refused). */
  ocr?: { core: string; language: string } | null;
}

export function nodeDocumentExtractor(options: NodeExtractorOptions): DocumentExtractor {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const ocr = options.ocr === undefined ? localOcrPaths() : options.ocr;
  let busy = false;
  return {
    async extract(kind: ExtractKind, bytes: Uint8Array): Promise<ExtractResult> {
      if (busy) return { ok: false, code: 'busy' };
      busy = true;
      try {
        return await new Promise<ExtractResult>((resolve) => {
          const worker = new Worker(options.workerUrl, {
            workerData: { kind, bytes, ocr },
            resourceLimits: { maxOldGenerationSizeMb: options.maxOldGenerationSizeMb ?? 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
            stdout: true,
            stderr: true,
          });
          let settled = false;
          const finish = (r: ExtractResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            void worker.terminate();
            resolve(r);
          };
          const timer = setTimeout(() => finish({ ok: false, code: 'timeout' }), timeoutMs);
          worker.once('message', (m: ExtractResult) => finish(m && typeof m === 'object' && 'ok' in m ? m : { ok: false, code: 'unreadable' }));
          // Out of memory (ERR_WORKER_OUT_OF_MEMORY) is a file too large to parse; anything else is unreadable.
          worker.once('error', (e: { code?: string }) => finish({ ok: false, code: e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'too_large' : 'unreadable' }));
          worker.once('exit', () => finish({ ok: false, code: 'unreadable' }));
        });
      } finally {
        busy = false;
      }
    },
  };
}
