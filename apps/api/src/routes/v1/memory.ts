import { Hono } from 'hono';
import {
  encryptedExportRequestSchema,
  plaintextExportRequestSchema,
  MEMORY_CATEGORIES,
  MEMORY_STATUSES,
  correctMemoryRequestSchema,
  createMemoryRequestSchema,
  memoryRetrievalRequestSchema,
  sharingRequestSchema,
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
  setSharing,
  setStatus,
  type VaultContext,
} from '../../memory/vault';
import { EXPORT_MIN_ITERATIONS, sealExport } from '../../crypto/export-envelope';
import { requireOwner } from '../../middleware/require-auth';
import { isRecentlyAuthenticated, reauthRequired, requireRecentAuth } from '../../middleware/reauth';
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
      (q['sharing'] !== undefined && !['private', 'family'].includes(q['sharing'])) ||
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
      sharing: q['sharing'] as 'private' | 'family' | undefined,
      limit: q['limit'] ? Number(q['limit']) : undefined,
    });
    return c.json({ memories, ...(limited ? { limited: true } : {}) });
  });

  // F10.9 (decision 9): the export is ENCRYPTED by default, under a passphrase the owner chooses now (the file opens
  // with that passphrase alone, independent of the server's keys). A readable export is a separate, deliberate action:
  // the typed confirmation phrase. Both need a password entered in the last 10 minutes, are audited with their format
  // and counts only, and are downloads that are never cached. Registered before /:id.
  routes.post('/export', requireRecentAuth(services), async (c) => {
    const { passphrase } = await parseJson(c, encryptedExportRequestSchema);
    const vault = ctx(c);
    const body = await exportMemories(vault);
    const sealed = await sealExport('evie-memory-export', body, passphrase, Math.max(EXPORT_MIN_ITERATIONS, config.password.iterations));
    await recordAudit(db, config.auditKeys, { userId: vault.userId, event: 'memory.exported', metadata: { format: 'encrypted', memories: body.memories.length } }, vault.now);
    noStore(c);
    c.header('content-disposition', `attachment; filename="evie-memories-${body.exportedAt.slice(0, 10)}.encrypted.json"`);
    return c.json(sealed);
  });

  routes.post('/export/plaintext', requireRecentAuth(services), async (c) => {
    await parseJson(c, plaintextExportRequestSchema);
    const vault = ctx(c);
    const body = await exportMemories(vault);
    await recordAudit(db, config.auditKeys, { userId: vault.userId, event: 'memory.exported', metadata: { format: 'plaintext', memories: body.memories.length } }, vault.now);
    noStore(c);
    c.header('content-disposition', `attachment; filename="evie-memories-${body.exportedAt.slice(0, 10)}-PLAINTEXT.json"`);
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
  // Family legacy: marking a memory shareable needs a recent password; making it private again does not.
  routes.put('/:id/sharing', requireOwner(services), async (c) => {
    const { sharing } = await parseJson(c, sharingRequestSchema);
    if (sharing === 'family' && !isRecentlyAuthenticated(c.get('auth'), services)) throw reauthRequired(services);
    return c.json({ memory: await setSharing(ctx(c), c.req.param('id'), sharing) });
  });
  routes.delete('/:id', requireRecentAuth(services), async (c) => {
    await deleteMemory(ctx(c), c.req.param('id'));
    return c.body(null, 204);
  });

  return routes;
}
