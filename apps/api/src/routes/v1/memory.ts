import { Hono } from 'hono';
import {
  MEMORY_CATEGORIES,
  MEMORY_STATUSES,
  correctMemoryRequestSchema,
  createMemoryRequestSchema,
  memoryRetrievalRequestSchema,
  memoryStatusRequestSchema,
  type MemoryCategory,
  type MemoryStatus,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { AppError } from '../../errors';
import {
  confirmCandidate,
  correctMemory,
  createMemory,
  deleteMemory,
  exportMemories,
  getMemory,
  searchMemories,
  rejectCandidate,
  setExcluded,
  setStatus,
  type VaultContext,
} from '../../memory/vault';
import { requireOwner } from '../../middleware/require-auth';
import { requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

// F5 owner data rights over the memory vault. Owner session (cookie + CSRF) on every route. The owner acting here
// needs no EVIE permission; EVIE's own use of memories (capture, recall) is gated by F2.6 permissions in capture.ts.
// Sensitive (password proof within the re-authentication window): deleting a memory, and exporting the vault.
const isoDate = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

export function memoryRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: { get(key: 'auth'): { userId: string } | undefined }): VaultContext => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return { db, auditKeys: config.auditKeys, userId: auth.userId, now: nowOf(services) };
  };
  const noStore = (c: { header(n: string, v: string): void }) => c.header('cache-control', 'no-store');

  routes.get('/', requireOwner(services), async (c) => {
    const q = c.req.query();
    const category = q['category'];
    const statuses = q['status']?.split(',').filter(Boolean);
    const source = q['source'];
    const bad =
      (category !== undefined && !(MEMORY_CATEGORIES as readonly string[]).includes(category)) ||
      (statuses !== undefined && statuses.some((s) => !(MEMORY_STATUSES as readonly string[]).includes(s))) ||
      (source !== undefined && !['owner', 'document', 'conversation'].includes(source)) ||
      ['eventFrom', 'eventTo', 'recordedFrom', 'recordedTo'].some((k) => q[k] !== undefined && !isoDate.test(q[k]!)) ||
      (q['excluded'] !== undefined && !['include', 'only', 'hide'].includes(q['excluded'])) ||
      (q['q'] !== undefined && q['q'].length > 200) ||
      (q['limit'] !== undefined && !/^\d{1,3}$/.test(q['limit']));
    if (bad) throw AppError.validation([{ path: 'query', message: 'Invalid filter.' }]);
    noStore(c);
    // F10.8: `limited` only when an encrypted search stopped at its section 7 bounds (never in plaintext mode).
    const { memories, limited } = await searchMemories(ctx(c), {
      q: q['q'],
      category: category as MemoryCategory | undefined,
      status: statuses as MemoryStatus[] | undefined,
      source: source as 'owner' | 'document' | 'conversation' | undefined,
      eventFrom: q['eventFrom'],
      eventTo: q['eventTo'],
      recordedFrom: q['recordedFrom'],
      recordedTo: q['recordedTo'],
      includeHistory: q['history'] === '1',
      excluded: q['excluded'] as 'include' | 'only' | 'hide' | undefined,
      limit: q['limit'] ? Number(q['limit']) : undefined,
    });
    return c.json({ memories, ...(limited ? { limited: true } : {}) });
  });

  // Registered before /:id. A download: attachment, never cached.
  routes.get('/export', requireRecentAuth(services), async (c) => {
    const vault = ctx(c);
    const body = await exportMemories(vault);
    await recordAudit(db, config.auditKeys, { userId: vault.userId, event: 'memory.exported', metadata: { memories: body.memories.length } }, vault.now);
    noStore(c);
    c.header('content-disposition', `attachment; filename="evie-memories-${body.exportedAt.slice(0, 10)}.json"`);
    return c.json(body);
  });

  routes.get('/:id', requireOwner(services), async (c) => {
    noStore(c);
    return c.json({ memory: await getMemory(ctx(c), c.req.param('id')) });
  });

  routes.post('/', requireOwner(services), async (c) => {
    const input = await parseJson(c, createMemoryRequestSchema);
    const evidence = input.evidence ?? { kind: 'owner_stated' as const, confidence: 'high' as const };
    const result = await createMemory(ctx(c), {
      category: input.category,
      content: input.content,
      subject: input.subject ?? null,
      attribute: input.attribute ?? null,
      eventTime: input.eventTime ?? null,
      status: 'active',
      change: 'created',
      evidence: {
        kind: evidence.kind,
        confidence: evidence.confidence,
        source:
          evidence.kind === 'owner_stated' ? { type: 'owner', ref: 'stated by the owner in EVIE' }
          : evidence.kind === 'source_documented' ? { type: 'document', ref: evidence.sourceRef ?? '' }
          : evidence.kind === 'observed' ? { type: 'conversation', ref: evidence.sourceRef ?? '' }
          : null,
        basis: evidence.basis ?? [],
      },
    });
    return c.json(result, 201);
  });

  routes.post('/:id/corrections', requireOwner(services), async (c) => {
    const input = await parseJson(c, correctMemoryRequestSchema);
    const result = await correctMemory(ctx(c), c.req.param('id'), {
      content: input.content,
      reason: input.reason ?? null,
      eventTime: input.eventTime ?? null,
      evidence: { kind: 'owner_stated', confidence: 'high', source: { type: 'owner', ref: 'corrected by the owner in EVIE' } },
      expectedVersion: input.expectedVersion,
    });
    return c.json(result);
  });

  routes.post('/:id/status', requireOwner(services), async (c) => {
    const { status } = await parseJson(c, memoryStatusRequestSchema);
    return c.json({ memory: await setStatus(ctx(c), c.req.param('id'), status) });
  });
  routes.post('/:id/confirm', requireOwner(services), async (c) => c.json({ memory: await confirmCandidate(ctx(c), c.req.param('id')) }));
  routes.post('/:id/reject', requireOwner(services), async (c) => {
    await rejectCandidate(ctx(c), c.req.param('id'));
    return c.body(null, 204);
  });
  routes.put('/:id/retrieval', requireOwner(services), async (c) => {
    const { excluded } = await parseJson(c, memoryRetrievalRequestSchema);
    return c.json({ memory: await setExcluded(ctx(c), c.req.param('id'), excluded) });
  });
  routes.delete('/:id', requireRecentAuth(services), async (c) => {
    await deleteMemory(ctx(c), c.req.param('id'));
    return c.body(null, 204);
  });

  return routes;
}
