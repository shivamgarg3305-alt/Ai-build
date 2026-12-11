// F6: PDF and Word files are uploaded as the raw body, with the file name in a header and the CSRF marker.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importLibraryFile, libraryOriginalUrl } from './api';

const ITEM = {
  id: 'i1', kind: 'document', title: 'Synthetic manual', mediaType: 'text/plain', version: 1, sizeBytes: 20, parts: 1, sourceName: 'Synthetic manual.pdf',
  originalType: 'application/pdf', excludedFromRetrieval: false, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z',
  content: '[page 1]\nSynthetic text', partList: [{ n: 1, startLine: 1, endLine: 2, chars: 23 }], versions: [{ version: 1, change: 'imported', sizeBytes: 20, recordedAt: '2026-12-11T00:00:00.000Z' }],
};

afterEach(() => vi.unstubAllGlobals());

describe('F6 web client: PDF and Word upload', () => {
  it('sends the file as it is, never as JSON, and links the original for download', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ item: ITEM }), { status: 201, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const file = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'Synthetic manual.pdf', { type: 'application/pdf' });
    const item = await importLibraryFile(file);
    expect(item.originalType).toBe('application/pdf');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/library/documents/file');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    expect(init.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'x-file-name': 'Synthetic%20manual.pdf' });
    expect(Object.keys(init.headers as object).map((k) => k.toLowerCase())).toContain('x-pappu-request');
    expect(libraryOriginalUrl('a/b')).toBe('/api/v1/library/a%2Fb/original');
  });
});
