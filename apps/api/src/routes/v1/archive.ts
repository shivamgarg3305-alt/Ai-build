// Reliability and continuity (R4; docs/ARCHIVE.md): the whole-archive export. The same protections as the memory and
// life exports (F10.9, decision 9): encrypted under an export passphrase by default; a readable file only with the typed
// confirmation phrase; both need the password within the last 10 minutes; audited with format and counts only; never
// cached. Importing an archive is a host-side command on a NEW installation (security CLI), never a web route.
import { Hono } from 'hono';
import { encryptedExportRequestSchema, plaintextExportRequestSchema } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { recordAudit } from '../../auth/audit';
import { exportArchive } from '../../continuity/archive';
import { EXPORT_MIN_ITERATIONS, sealExport, summarizeArchive } from '../../crypto/export-envelope';
import { requireRecentAuth } from '../../middleware/reauth';
import { parseJson } from '../../middleware/validate';
import { nowOf, type Services } from '../../services';

export function archiveRoutes(services: Services) {
  const { db, config } = services;
  const routes = new Hono<AppEnv>();
  const ctx = (userId: string) => ({ db, userId, auditKeys: config.auditKeys, now: nowOf(services) });

  routes.post('/export', requireRecentAuth(services), async (c) => {
    const { passphrase } = await parseJson(c, encryptedExportRequestSchema);
    const x = ctx(c.get('auth')!.userId);
    const body = await exportArchive(x);
    const sealed = await sealExport('evie-archive', body, passphrase, Math.max(EXPORT_MIN_ITERATIONS, config.password.iterations));
    await recordAudit(db, config.auditKeys, { userId: x.userId, event: 'archive.exported', metadata: { format: 'encrypted', ...summarizeArchive('evie-archive', body as unknown as Record<string, unknown>).counts } }, x.now);
    c.header('cache-control', 'no-store');
    c.header('content-disposition', `attachment; filename="evie-archive-${body.exportedAt.slice(0, 10)}.encrypted.json"`);
    return c.json(sealed);
  });

  routes.post('/export/plaintext', requireRecentAuth(services), async (c) => {
    await parseJson(c, plaintextExportRequestSchema);
    const x = ctx(c.get('auth')!.userId);
    const body = await exportArchive(x);
    await recordAudit(db, config.auditKeys, { userId: x.userId, event: 'archive.exported', metadata: { format: 'plaintext', ...summarizeArchive('evie-archive', body as unknown as Record<string, unknown>).counts } }, x.now);
    c.header('cache-control', 'no-store');
    c.header('content-disposition', `attachment; filename="evie-archive-${body.exportedAt.slice(0, 10)}-PLAINTEXT.json"`);
    return c.json(body);
  });
  return routes;
}
