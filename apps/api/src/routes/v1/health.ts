import { Hono } from 'hono';
import type { HealthResponse, PublicHealthResponse } from '@assistant/shared';
import type { AppEnv } from '../../app-env';
import { getCoreLayers } from '../../assistant/core';
import { ensureInstructionRevisions } from '../../assistant/ledger';
import { verifyAuditChain } from '../../auth/audit';
import { requireOwner } from '../../middleware/require-auth';
import type { Services } from '../../services';

const REQUIRED_TABLES = ['users', 'instruction_revisions', 'personality_settings', 'user_preferences', 'ai_usage'] as const;

export function healthRoutes(services: Services) {
  const routes = new Hono<AppEnv>();

  // Public liveness only (F2.2, V11): the process is up and answering. No version, environment, driver, schema or
  // database state is revealed, and no database work is done for an unauthenticated caller.
  routes.get('/', (c) => {
    const body: PublicHealthResponse = { status: 'ok' };
    return c.json(body);
  });

  // Full detail, only for the designated owner (owner_binding). Any other account's session gets 403 owner_required,
  // and with no binding (an ambiguous legacy database) nobody does: diagnose from the server logs instead.
  routes.get('/details', requireOwner(services), async (c) => {
    const log = c.get('logger');
    const started = performance.now();
    let dbStatus: 'ok' | 'error' = 'ok';
    let schema: 'ready' | 'missing' | 'unknown' = 'unknown';
    try {
      await services.db.ping();
      const found = await services.db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${REQUIRED_TABLES.map(() => '?').join(', ')})`,
        [...REQUIRED_TABLES],
      );
      schema = found.length === REQUIRED_TABLES.length ? 'ready' : 'missing';
    } catch (err) {
      dbStatus = 'error';
      log.error('health check: database unavailable', { err });
    }
    const latencyMs = Math.round((performance.now() - started) * 10) / 10;

    // The permanent identity layers are verified against the persisted ledger.
    let instructionsStatus: 'ok' | 'error' = 'error';
    if (dbStatus === 'ok' && schema === 'ready') {
      try {
        await ensureInstructionRevisions(services.db);
        instructionsStatus = 'ok';
      } catch (err) {
        log.error('health check: instruction integrity failed', { err });
      }
    }
    const version = (id: 'identity' | 'constitution' | 'personality', layers: Awaited<ReturnType<typeof getCoreLayers>>) =>
      layers.find((layer) => layer.id === id)?.version ?? 'unknown';
    const layers = await getCoreLayers();

    // F2.5: the full audit-chain walk. Anything but 'verified' is reported as degraded, never as healthy.
    let audit: HealthResponse['checks']['audit'] = { status: 'error', entries: 0, legacyRecords: 0, legacySealed: false, failureCount: 0, failures: [] };
    if (dbStatus === 'ok' && schema === 'ready') {
      try {
        const result = await verifyAuditChain(services.db, services.config.auditKeys);
        audit = { status: result.status, entries: result.entries, legacyRecords: result.legacy.count, legacySealed: result.legacy.sealed, failureCount: result.failureCount, failures: result.failures };
        if (result.status === 'failed') log.error('health check: audit chain verification failed', { failureCount: result.failureCount, codes: result.failures.map((f) => f.code) });
      } catch (err) {
        log.error('health check: audit chain could not be verified', { err });
      }
    }

    const healthy = dbStatus === 'ok' && schema === 'ready' && instructionsStatus === 'ok' && audit.status === 'verified';
    const body: HealthResponse = {
      status: healthy ? 'ok' : 'degraded',
      version: services.config.version,
      environment: services.config.env,
      time: new Date().toISOString(),
      checks: {
        database: { status: dbStatus, driver: services.db.driver, latencyMs, schema },
        instructions: {
          status: instructionsStatus,
          identityVersion: version('identity', layers),
          constitutionVersion: version('constitution', layers),
          personalityVersion: version('personality', layers),
        },
        audit,
      },
    };
    return c.json(body, healthy ? 200 : 503);
  });

  return routes;
}
