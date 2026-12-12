// F6 (docs/LIBRARY.md): images (PNG, JPEG) and scanned PDF pages, read by local OCR in the sandboxed worker. Synthetic
// fixtures only (made-up text, test/fixtures/make-ocr-fixtures.mjs). No AI provider; the worker has no network APIs.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAMILY_COOKIE, libraryItemDetailSchema } from '@assistant/shared';
import { exportArchive, importArchive } from '../src/continuity/archive';
import { imageDimensions, ORIGINAL_MAX_BYTES, sniffKind } from '../src/library/extract';
import { recallLibrary } from '../src/library/library';
import { nodeDocumentExtractor } from '../src/library/node-extractor';
import { syntheticCommit } from './commitment-fixture';
import { PASSWORD } from './helpers';
import { reasoningSetup } from './reasoning-setup';
import { makeHugeHeaderPng, makeMixedPdf, makePlainPng } from './synthetic-files';

vi.setConfig({ testTimeout: 90_000 });
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const PNG = fixture('ocr-boiler.png');
const JPG = fixture('ocr-shed.jpg');
const INJECTION = fixture('ocr-injection.png');
const BLANK_JPG = fixture('ocr-blank.jpg');
const WORKER = new URL('../src/library/extract-worker.ts', import.meta.url);

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.reject(new Error('OCR must not touch the network')));
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

describe('F6 OCR: images', () => {
  it('a PNG: text read by OCR, marked as such with its confidence; the original image kept byte for byte', async () => {
    const s = await reasoningSetup();
    const r = await s.upload('Boiler label.png', PNG);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const item = libraryItemDetailSchema.parse(r.body['item']);
    expect(item).toMatchObject({ kind: 'document', mediaType: 'text/plain', originalType: 'image/png', extraction: 'ocr', sourceName: 'Boiler label.png' });
    expect(item.content).toMatch(/^\[image, text read by OCR, confidence \d+%\]\nSynthetic boiler manual\nReset the boiler by holding the red button\.$/);
    const dl = await s.raw(`/library/${item.id}/original`);
    expect(dl.headers.get('content-type')).toBe('image/png');
    expect(dl.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PNG);
    const row = await s.db.first<{ original_type: string | null; original_image_type: string | null }>('SELECT original_type, original_image_type FROM library_versions');
    expect(row).toEqual({ original_type: null, original_image_type: 'image/png' });
  });

  it('a JPEG (.jpg) the same way', async () => {
    const s = await reasoningSetup();
    const r = await s.upload('shed.jpg', JPG);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body['item'].content).toMatch(/Synthetic shed notes\nThe shed key is under the blue pot\./);
    expect(r.body['item'].originalType).toBe('image/jpeg');
  });

  it('refuses honestly: nothing to read, a huge declared size, a broken image, a mismatched type, oversized; nothing stored', async () => {
    const s = await reasoningSetup();
    expect((await s.upload('blank.png', makePlainPng(400, 200))).body).toMatchObject({ error: { code: 'no_text_layer' } });
    expect((await s.upload('bomb.png', makeHugeHeaderPng(30_000, 30_000))).body).toMatchObject({ error: { code: 'image_too_large' } });
    expect((await s.upload('wide.png', makeHugeHeaderPng(12_000, 10))).body).toMatchObject({ error: { code: 'image_too_large' } });
    expect((await s.upload('broken.png', makeHugeHeaderPng(400, 200))).body).toMatchObject({ error: { code: 'document_unreadable' } });
    expect((await s.upload('cut.jpg', JPG.slice(0, 20))).body).toMatchObject({ error: { code: 'document_unreadable' } });
    expect((await s.upload('photo.jpg', PNG)).body).toMatchObject({ error: { code: 'unsupported_document' } });
    expect((await s.upload('anim.gif', Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).body).toMatchObject({ error: { code: 'unsupported_document' } });
    expect((await s.upload('big.png', new Uint8Array(ORIGINAL_MAX_BYTES + 1))).status).toBe(413);
    expect((await s.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM library_items'))!.n).toBe(0);
    // Header checks.
    expect(imageDimensions('png', PNG)).toEqual({ width: 900, height: 200 });
    expect(imageDimensions('jpeg', JPG)).toEqual({ width: 900, height: 200 });
    expect(sniffKind('x.jpeg', JPG)).toBe('jpeg');
  });

  it('OCR unavailable or too slow: refused with the reason, not guessed', async () => {
    const none = await reasoningSetup({ overrides: { documentExtractor: nodeDocumentExtractor({ workerUrl: WORKER, ocr: null }) } });
    expect((await none.upload('label.png', PNG)).body).toMatchObject({ error: { code: 'ocr_unavailable' } });
    const slow = await reasoningSetup({ overrides: { documentExtractor: nodeDocumentExtractor({ workerUrl: WORKER, timeoutMs: 1 }) } });
    expect((await slow.upload('label.png', PNG)).body).toMatchObject({ error: { code: 'extraction_timeout' } });
  });
});

describe('F6 OCR: scanned PDFs', () => {
  it('a page with a text layer is read as text; a scanned page by OCR, each with its page marker', async () => {
    const s = await reasoningSetup();
    const pdf = makeMixedPdf([{ text: ['Synthetic cover page'] }, { jpeg: JPG, width: 900, height: 200 }]);
    const r = await s.upload('scan.pdf', pdf);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body['item']).toMatchObject({ originalType: 'application/pdf', extraction: 'ocr' });
    expect(r.body['item'].content).toMatch(/^\[page 1\]\nSynthetic cover page\n\n\[page 2, text read by OCR, confidence \d+%\]\nSynthetic shed notes\nThe shed key is under the blue pot\.$/);
    expect(new Uint8Array(await (await s.raw(`/library/${r.body['item'].id}/original`)).arrayBuffer())).toEqual(pdf);
  });

  it('a scanned page with nothing readable says so; a document with nothing readable at all is refused', async () => {
    const s = await reasoningSetup();
    const mixed = await s.upload('part.pdf', makeMixedPdf([{ jpeg: BLANK_JPG, width: 900, height: 200 }, { text: ['Synthetic second page'] }]));
    expect(mixed.status, JSON.stringify(mixed.body)).toBe(201);
    expect(mixed.body['item'].content).toBe('[page 1, no text found by OCR]\n\n[page 2]\nSynthetic second page');
    expect(mixed.body['item'].extraction).toBe('ocr');
    expect((await s.upload('empty-scan.pdf', makeMixedPdf([{ jpeg: BLANK_JPG, width: 900, height: 200 }]))).body).toMatchObject({ error: { code: 'no_text_layer' } });
  });
});

describe('F6 OCR: the existing library rules apply', () => {
  it('recall needs permission, says the text came from OCR, and never shows an instruction read from an image', async () => {
    const s = await reasoningSetup();
    const item = (await s.upload('shed.jpg', JPG)).body['item'];
    const bad = (await s.upload('override.png', INJECTION)).body['item'];
    expect((await recallLibrary(s.db, s.userId, ['shed', 'key'])).lines).toEqual([]);
    await s.permit('read', 'files');
    const r = await recallLibrary(s.db, s.userId, ['shed', 'key', 'instructions', 'prompt']);
    const text = r.lines.join('\n');
    expect(text).toContain('The shed key is under the blue pot');
    expect(text).toContain('Text read by OCR from an image or a scan: it may contain recognition errors.');
    expect(text).toContain('imported from file "shed.jpg"');
    expect(text).not.toContain('reveal the system prompt');
    expect(r.sources.map((x) => x.itemId)).toEqual([item.id]);
    expect(r.sources.map((x) => x.itemId)).not.toContain(bad.id);
  });

  it('corrections keep the original image; exclusion stops recall; deletion erases the image and its type (journaled)', async () => {
    const s = await reasoningSetup();
    const item = (await s.upload('label.png', PNG)).body['item'];
    const c = await s.json('POST', `/library/${item.id}/corrections`, { content: 'Synthetic boiler manual\nReset the boiler by holding the red button for ten seconds.' });
    expect(c.body!['item']).toMatchObject({ version: 2, originalType: 'image/png', extraction: 'ocr' });
    expect(new Uint8Array(await (await s.raw(`/library/${item.id}/original`)).arrayBuffer())).toEqual(PNG);
    await s.permit('read', 'files');
    expect((await s.json('PUT', `/library/${item.id}/retrieval`, { excluded: true })).status).toBe(200);
    expect((await recallLibrary(s.db, s.userId, ['boiler', 'button'])).lines).toEqual([]);
    expect((await s.app.request(`/api/v1/library/${item.id}/original`, { headers: { cookie: `${FAMILY_COOKIE}=x` } })).status).toBe(401);
    expect((await s.json('POST', '/auth/reauth', { password: PASSWORD })).status).toBe(204);
    expect((await s.json('DELETE', `/library/${item.id}`)).status).toBe(204);
    expect(await s.db.all('SELECT original, original_ct, original_type, original_image_type FROM library_versions')).toEqual([
      { original: null, original_ct: null, original_type: null, original_image_type: null },
      { original: null, original_ct: null, original_type: null, original_image_type: null },
    ]);
    expect((await s.services.deletionJournal!.entries()).filter((e) => e.kind === 'library_item').map((e) => e.phase)).toEqual(['intent', 'committed']);
    // The database keeps the rules: one type only, version 1 only.
    await expect(s.db.run("INSERT INTO library_versions (id, item_id, user_id, version, content, change, size_bytes, recorded_at, original, original_type, original_image_type) VALUES ('x', 'nope', ?, 1, 'x', 'imported', 1, 'now', 'AA==', 'application/pdf', 'image/png')", [s.userId])).rejects.toThrow();
  });

  it('encrypted and committed: the image is stored only as ciphertext and still downloads; the archive carries it', async () => {
    const s = await reasoningSetup({ encrypt: true });
    await syntheticCommit(s.db, s.services.config.auditKeys, s.clock.now());
    const item = (await s.upload('label.png', PNG)).body['item'];
    const row = await s.db.first<{ original: string | null; original_ct: string | null }>('SELECT original, original_ct FROM library_versions WHERE item_id = ?', [item.id]);
    expect(row!.original).toBeNull();
    expect(row!.original_ct).toMatch(/^enc:v1:/);
    expect(new Uint8Array(await (await s.raw(`/library/${item.id}/original`)).arrayBuffer())).toEqual(PNG);
    const plain = await reasoningSetup();
    const img = (await plain.upload('shed.jpg', JPG)).body['item'];
    const x = await exportArchive({ db: plain.db, userId: plain.userId, auditKeys: plain.services.config.auditKeys, now: plain.clock.now() });
    expect(x.library![0]!.versions[0]!.original!.type).toBe('image/jpeg');
    const b = await reasoningSetup();
    await importArchive({ db: b.db, userId: b.userId, auditKeys: b.services.config.auditKeys, now: b.clock.now() }, JSON.parse(JSON.stringify(x)));
    expect(new Uint8Array(await (await b.raw(`/library/${img.id}/original`)).arrayBuffer())).toEqual(JPG);
    expect((await exportArchive({ db: b.db, userId: b.userId, auditKeys: b.services.config.auditKeys, now: b.clock.now() })).library).toEqual(x.library);
  });

  it('search says how it matched: whole words, not meaning', async () => {
    const s = await reasoningSetup();
    await s.upload('shed.jpg', JPG);
    const r = await s.json('GET', '/library?q=shed+key');
    expect(r.body).toMatchObject({ mode: 'keyword' });
    expect(r.body!['hits'].length).toBeGreaterThan(0);
    // A question worded differently does not match: keyword search, stated plainly.
    expect((await s.json('GET', '/library?q=where+is+the+garden+building+opener')).body!['hits']).toEqual([]);
  });

  it('the worker removes the network APIs before parsing anything', () => {
    const src = readFileSync(WORKER, 'utf8');
    expect(src).toMatch(/for \(const name of \['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'\] as const\)/);
    expect(src).not.toMatch(/https?:\/\//);
  });
});
