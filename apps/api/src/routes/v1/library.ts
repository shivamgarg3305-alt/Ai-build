// F6 (docs/LIBRARY.md): the owner's knowledge library. Owner session only. Imported text is data: it is stored and
// shown, never obeyed. Deleting needs the password within the last 10 minutes and is journaled.
import { Hono, type Context } from 'hono';
import {
  correctLibraryItemRequestSchema,
  createNoteRequestSchema,
  importDocumentRequestSchema,
  proposeFromLibraryRequestSchema,
  renameLibraryItemRequestSchema,
} from '@assistant/shared';
import { z } from 'zod';
import type { AppEnv } from '../../app-env';
import { AppError } from '../../errors';
import {
  correctItem,
  createNote,
  deleteItem,
  getItem,
  getVersionText,
  importDocument,
  listItems,
  proposeMemory,
  renameItem,
  searchLibrary,
  setItemExcluded,
  type LibraryContext,
} from '../../library/library';
import { tokens } from '../../memory/capture';
import { requireOwner } from '../../middleware/require-auth';
import { requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

export function libraryRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: Context<AppEnv>): LibraryContext => ({ db, userId: c.get('auth')!.userId, auditKeys: config.auditKeys, now: nowOf(services) });
  const noStore = (c: Context<AppEnv>) => c.header('cache-control', 'no-store');

  routes.get('/', requireOwner(services), async (c) => {
    noStore(c);
    const kind = c.req.query('kind');
    if (kind !== undefined && kind !== 'note' && kind !== 'document') throw AppError.validation([{ path: 'kind', message: 'note or document.' }]);
    const q = (c.req.query('q') ?? '').trim();
    const items = await listItems(ctx(c), kind);
    if (!q) return c.json({ items });
    if (q.length < 3 || q.length > 200) throw AppError.validation([{ path: 'q', message: 'Search for 3 to 200 characters.' }]);
    const { hits, limited } = await searchLibrary(ctx(c), tokens(q));
    const kept = kind ? hits.filter((h) => h.kind === kind) : hits;
    const ids = new Set(kept.map((h) => h.itemId));
    return c.json({ items: items.filter((i) => ids.has(i.id)), hits: kept, limited });
  });
  routes.post('/notes', requireOwner(services), async (c) => {
    const input = await parseJson(c, createNoteRequestSchema);
    return c.json({ item: await createNote(ctx(c), input) }, 201);
  });
  routes.post('/documents', requireOwner(services), async (c) => {
    const input = await parseJson(c, importDocumentRequestSchema);
    return c.json({ item: await importDocument(ctx(c), input) }, 201);
  });
  routes.get('/:id', requireOwner(services), async (c) => {
    noStore(c);
    return c.json({ item: await getItem(ctx(c), c.req.param('id')) });
  });
  routes.get('/:id/versions/:version', requireOwner(services), async (c) => {
    noStore(c);
    const v = z.coerce.number().int().positive().safeParse(c.req.param('version'));
    if (!v.success) throw AppError.validation([{ path: 'version', message: 'A version number.' }]);
    return c.json(await getVersionText(ctx(c), c.req.param('id'), v.data));
  });
  routes.put('/:id/title', requireOwner(services), async (c) => {
    const { title } = await parseJson(c, renameLibraryItemRequestSchema);
    return c.json({ item: await renameItem(ctx(c), c.req.param('id'), title) });
  });
  routes.post('/:id/corrections', requireOwner(services), async (c) => {
    const input = await parseJson(c, correctLibraryItemRequestSchema);
    return c.json({ item: await correctItem(ctx(c), c.req.param('id'), input) });
  });
  routes.put('/:id/retrieval', requireOwner(services), async (c) => {
    const { excluded } = await parseJson(c, z.strictObject({ excluded: z.boolean() }));
    return c.json({ item: await setItemExcluded(ctx(c), c.req.param('id'), excluded) });
  });
  routes.post('/:id/memories', requireOwner(services), async (c) => {
    const input = await parseJson(c, proposeFromLibraryRequestSchema);
    return c.json(await proposeMemory(ctx(c), c.req.param('id'), input), 201);
  });
  routes.delete('/:id', requireRecentAuth(services), async (c) => {
    if (!(await deleteItem(ctx(c), c.req.param('id')))) throw AppError.notFound('Library item not found.');
    return c.body(null, 204);
  });
  return routes;
}
