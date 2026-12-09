import { Hono } from 'hono';
import {
  encryptedExportRequestSchema,
  plaintextExportRequestSchema,
  LIFE_ENTITY_TYPES,
  LIFE_STATUSES,
  correctLifeLinkRequestSchema,
  createLifeEntityRequestSchema,
  createLifeLinkRequestSchema,
  lifeLinkStatusRequestSchema,
  lifeRetrievalRequestSchema,
  sharingRequestSchema,
  lifeStatusRequestSchema,
  lifeVersionRequestSchema,
  type LifeEntityType,
  type LifeStatus,
} from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { AppError } from '../../errors';
import {
  addVersion,
  correctLink,
  createEntity,
  createLink,
  deleteEntity,
  deleteLink,
  evidenceFromRequest,
  exportLife,
  getEntity,
  getLink,
  searchEntities,
  setEntityExcluded,
  setEntitySharing,
  setEntityStatus,
  setLinkStatus,
  timeline,
  type LifeContext,
} from '../../life/graph';
import { EXPORT_MIN_ITERATIONS, sealExport } from '../../crypto/export-envelope';
import { requireOwner } from '../../middleware/require-auth';
import { isRecentlyAuthenticated, reauthRequired, requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

// F6 life understanding: the owner's timeline and personal knowledge graph. Owner session (cookie + CSRF) on every
// route; the owner acting here needs no EVIE permission. EVIE's own use (recall into a conversation) is gated by the
// F2.6 'read' permission on 'memories' (life/recall.ts). Nothing here is reachable by a model or created from a
// conversation. Sensitive (password proof within the re-authentication window): deleting a record or a relationship,
// and exporting.
const isoDate = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

export function lifeRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (c: { get(key: 'auth'): { userId: string } | undefined }): LifeContext => {
    const auth = c.get('auth');
    if (!auth) throw AppError.unauthorized();
    return { db, auditKeys: config.auditKeys, userId: auth.userId, now: nowOf(services) };
  };
  const noStore = (c: { header(n: string, v: string): void }) => c.header('cache-control', 'no-store');
  const bad = () => AppError.validation([{ path: 'query', message: 'Invalid filter.' }]);
  const list = (v: string | undefined) => v?.split(',').filter(Boolean);

  routes.get('/entities', requireOwner(services), async (c) => {
    const q = c.req.query();
    const types = list(q['type']);
    const statuses = list(q['status']);
    if (
      (types && types.some((t) => !(LIFE_ENTITY_TYPES as readonly string[]).includes(t))) ||
      (statuses && statuses.some((s) => !(LIFE_STATUSES as readonly string[]).includes(s))) ||
      (q['excluded'] !== undefined && !['include', 'only', 'hide'].includes(q['excluded'])) ||
      (q['sharing'] !== undefined && !['private', 'family'].includes(q['sharing'])) ||
      (q['q'] !== undefined && q['q'].length > 200) ||
      (q['limit'] !== undefined && !/^\d{1,3}$/.test(q['limit']))
    ) throw bad();
    noStore(c);
    // F10.8: `limited` only when an encrypted search stopped at its section 7 bounds (never in plaintext mode).
    const { entities, limited } = await searchEntities(ctx(c), {
      type: types as LifeEntityType[] | undefined,
      status: statuses as LifeStatus[] | undefined,
      q: q['q'],
      excluded: q['excluded'] as 'include' | 'only' | 'hide' | undefined,
      sharing: q['sharing'] as 'private' | 'family' | undefined,
      limit: q['limit'] ? Number(q['limit']) : undefined,
    });
    return c.json({ entities, ...(limited ? { limited: true } : {}) });
  });

  routes.get('/timeline', requireOwner(services), async (c) => {
    const q = c.req.query();
    const types = list(q['type']);
    const statuses = list(q['status']);
    if (
      (types && types.some((t) => !([...LIFE_ENTITY_TYPES, 'memory'] as readonly string[]).includes(t))) ||
      (statuses && statuses.some((s) => !(LIFE_STATUSES as readonly string[]).includes(s))) ||
      ['from', 'to'].some((k) => q[k] !== undefined && !isoDate.test(q[k]!)) ||
      (q['memories'] !== undefined && !['0', '1'].includes(q['memories'])) ||
      (q['q'] !== undefined && q['q'].length > 200)
    ) throw bad();
    noStore(c);
    return c.json(await timeline(ctx(c), { types, status: statuses as LifeStatus[] | undefined, from: q['from'], to: q['to'], q: q['q'], memories: q['memories'] !== '0' }));
  });

  // F10.9 (decision 9): encrypted by default under the owner's export passphrase; a readable export only through the
  // separate, confirmed action. Recent password, audited (format and counts only), never cached.
  routes.post('/export', requireRecentAuth(services), async (c) => {
    const { passphrase } = await parseJson(c, encryptedExportRequestSchema);
    const life = ctx(c);
    const body = await exportLife(life);
    const sealed = await sealExport('evie-life-export', body, passphrase, Math.max(EXPORT_MIN_ITERATIONS, config.password.iterations));
    await recordAudit(db, config.auditKeys, { userId: life.userId, event: 'life.exported', metadata: { format: 'encrypted', entities: body.entities.length, links: body.links.length } }, life.now);
    noStore(c);
    c.header('content-disposition', `attachment; filename="evie-life-${body.exportedAt.slice(0, 10)}.encrypted.json"`);
    return c.json(sealed);
  });

  routes.post('/export/plaintext', requireRecentAuth(services), async (c) => {
    await parseJson(c, plaintextExportRequestSchema);
    const life = ctx(c);
    const body = await exportLife(life);
    await recordAudit(db, config.auditKeys, { userId: life.userId, event: 'life.exported', metadata: { format: 'plaintext', entities: body.entities.length, links: body.links.length } }, life.now);
    noStore(c);
    c.header('content-disposition', `attachment; filename="evie-life-${body.exportedAt.slice(0, 10)}-PLAINTEXT.json"`);
    return c.json(body);
  });

  routes.get('/entities/:id', requireOwner(services), async (c) => {
    const asOf = c.req.query('asOf');
    if (asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw bad();
    noStore(c);
    return c.json({ entity: await getEntity(ctx(c), c.req.param('id'), asOf) });
  });

  routes.post('/entities', requireOwner(services), async (c) => {
    const input = await parseJson(c, createLifeEntityRequestSchema);
    const result = await createEntity(ctx(c), {
      type: input.type,
      title: input.title,
      details: input.details,
      note: input.note ?? null,
      effectiveTime: input.effectiveTime ?? null,
      evidence: evidenceFromRequest(input.evidence, 'stated by the owner in EVIE'),
    });
    return c.json(result, 201);
  });

  routes.post('/entities/:id/versions', requireOwner(services), async (c) => {
    const input = await parseJson(c, lifeVersionRequestSchema);
    const entity = await addVersion(ctx(c), c.req.param('id'), {
      change: input.change,
      title: input.title,
      details: input.details,
      note: input.note ?? null,
      effectiveTime: input.effectiveTime,
      evidence: evidenceFromRequest(input.evidence, input.change === 'corrected' ? 'corrected by the owner in EVIE' : 'stated by the owner in EVIE'),
      expectedVersion: input.expectedVersion,
    });
    return c.json({ entity });
  });

  routes.post('/entities/:id/status', requireOwner(services), async (c) => {
    const { status } = await parseJson(c, lifeStatusRequestSchema);
    return c.json({ entity: await setEntityStatus(ctx(c), c.req.param('id'), status) });
  });

  routes.put('/entities/:id/retrieval', requireOwner(services), async (c) => {
    const { excluded } = await parseJson(c, lifeRetrievalRequestSchema);
    return c.json({ entity: await setEntityExcluded(ctx(c), c.req.param('id'), excluded) });
  });

  // Family legacy: marking a record shareable needs a recent password; making it private again does not.
  routes.put('/entities/:id/sharing', requireOwner(services), async (c) => {
    const { sharing } = await parseJson(c, sharingRequestSchema);
    if (sharing === 'family' && !isRecentlyAuthenticated(c.get('auth'), services)) throw reauthRequired(services);
    return c.json({ entity: await setEntitySharing(ctx(c), c.req.param('id'), sharing) });
  });

  routes.delete('/entities/:id', requireRecentAuth(services), async (c) => {
    await deleteEntity(ctx(c), c.req.param('id'));
    return c.body(null, 204);
  });

  routes.get('/links/:id', requireOwner(services), async (c) => {
    noStore(c);
    return c.json({ link: await getLink(ctx(c), c.req.param('id')) });
  });

  routes.post('/links', requireOwner(services), async (c) => {
    const input = await parseJson(c, createLifeLinkRequestSchema);
    const link = await createLink(ctx(c), { ...input, note: input.note ?? null, evidence: evidenceFromRequest(input.evidence, 'stated by the owner in EVIE') });
    return c.json({ link }, 201);
  });

  routes.post('/links/:id/corrections', requireOwner(services), async (c) => {
    const input = await parseJson(c, correctLifeLinkRequestSchema);
    const link = await correctLink(ctx(c), c.req.param('id'), { ...input, evidence: evidenceFromRequest(input.evidence, 'corrected by the owner in EVIE') });
    return c.json({ link });
  });

  routes.post('/links/:id/status', requireOwner(services), async (c) => {
    const { status } = await parseJson(c, lifeLinkStatusRequestSchema);
    return c.json({ link: await setLinkStatus(ctx(c), c.req.param('id'), status) });
  });

  routes.delete('/links/:id', requireRecentAuth(services), async (c) => {
    await deleteLink(ctx(c), c.req.param('id'));
    return c.body(null, 204);
  });

  return routes;
}
