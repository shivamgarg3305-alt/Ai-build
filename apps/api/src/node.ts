import { serve } from '@hono/node-server';
import { AiProviderRegistry } from './ai/registry';
import { registerAiProviders } from './ai/setup';
import { createApp } from './app';
import { sealLegacyAudit, verifyAuditChain } from './auth/audit';
import { purgeExpiredSessions } from './auth/sessions';
import { InstructionIntegrityError, ensureInstructionRevisions } from './assistant/ledger';
import { SqliteDatabase } from './db/sqlite';
import { loadConfig } from './env';
import { ConfigError } from './errors';
import { InProcessJobRunner } from './jobs/in-process';
import { loadDotEnv } from './load-env';
import { openNodeJournal } from './journal/node-journal';
import { LockError, acquireServerLock, type HeldLock } from './journal/locks';
import { gateCheck } from './journal/rebuild-blocks';
import { createLogger } from './logger';
import type { Services } from './services';
import { nodeStaticAssets } from './static/node-assets';
import { backgroundTick } from './notifications/background';
import { startProactiveScheduler } from './notifications/scheduler';
import { nodeDocumentExtractor } from './library/node-extractor';
import { LocalFsStorage } from './storage/local';
import { hostUsageProbe } from './continuity/host-usage';

loadDotEnv();

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    console.error('Run `npm run setup` to create a .env file.');
    process.exit(1);
  }
  throw error;
}

const logger = createLogger({ level: config.logLevel, bindings: { service: 'api' } });
// P1: one server per database, and never while a deletion-journal recovery holds the maintenance lock. A lock whose
// holder might still be running is never overridden (fail closed).
let serverLock: HeldLock | null = null;
if (config.databasePath !== ':memory:') {
  try {
    serverLock = acquireServerLock(config.databasePath, config.deletionJournal.path);
  } catch (error) {
    if (error instanceof LockError) {
      logger.error('refusing to start', { code: error.code });
      console.error(`Refusing to start: ${error.code}. See docs/RUNBOOKS.md (deletion journal, server lock).`);
      process.exit(1);
    }
    throw error;
  }
  process.on('exit', () => serverLock?.release());
}
const db = SqliteDatabase.open(config.databasePath);
const jobs = new InProcessJobRunner(logger);
const aiRegistry = new AiProviderRegistry();
registerAiProviders(aiRegistry, config);
if (config.deviceKeysEphemeral) logger.warn('DEVICE_KEYS is not set (NODE_ENV=test only): using a per-process key; trusted devices will not survive a restart');
if (config.throttleKeysEphemeral) {
  logger.warn('THROTTLE_KEYS is not set (NODE_ENV=test only): using a per-process key; login throttle state will not survive a restart');
}
logger.info('ai provider', { provider: config.ai.provider, model: config.ai.model, activation: config.ai.activation, registered: aiRegistry.list() });

// Refuse to start if the permanent identity layers changed without a deliberate version bump.
// If the tables are simply not migrated yet, keep running: /health reports it.
try {
  await ensureInstructionRevisions(db);
} catch (error) {
  if (error instanceof InstructionIntegrityError) {
    logger.error('instruction integrity check failed; refusing to start', { err: error });
    process.exit(1);
  }
  logger.warn('instruction ledger not ready; run `npm run db:migrate`', { err: error });
}
// F2.5: seal the pre-chain audit rows (once; a no-op afterwards) and verify the whole chain. A failure is logged loudly
// and reported by the owner's health check; audit writes then refuse to run (fail closed) until the owner investigates.
if (config.auditKeysEphemeral) logger.warn('AUDIT_KEYS is not set (NODE_ENV=test only): using a per-process key; the audit history will not verify after a restart');
try {
  if (await sealLegacyAudit(db, config.auditKeys, new Date())) logger.info('legacy audit records sealed into the audit chain');
  const audit = await verifyAuditChain(db, config.auditKeys);
  if (audit.status === 'verified') logger.info('audit chain verified', { entries: audit.entries, legacyRecords: audit.legacy.count });
  else logger.error('audit chain NOT verified', { status: audit.status, failureCount: audit.failureCount, codes: audit.failures.map((f) => f.code) });
} catch (error) {
  logger.error('audit chain could not be sealed or verified', { err: error });
}
// The deletion journal: opened and fully verified at startup. Unavailable or not verified: every deletion is refused
// (decision 10) until the journal verifies again; everything else keeps working.
let deletionJournal: Awaited<ReturnType<typeof openNodeJournal>> = null;
try {
  deletionJournal = await openNodeJournal(config);
  if (!deletionJournal) logger.error('deletion journal NOT configured (DELETION_JOURNAL_KEYS and DELETION_JOURNAL_PATH): deletion is refused until it is');
  else {
    // P3: deletion resumes only if the journal AND the audit chain verify and every rebuild block is valid.
    const gate = await gateCheck(deletionJournal, db, config.auditKeys);
    if (gate.code === null) logger.info('deletion journal verified', { blocks: gate.gate?.blocks.length ?? 0 });
    else logger.error('deletion journal gate NOT passed: deletion is refused', { journal: gate.journal, audit: gate.audit, code: gate.code });
  }
} catch (error) {
  logger.error('deletion journal could not be opened: deletion is refused', { err: error });
  deletionJournal = null;
}
const services: Services = {
  config,
  deletionJournal,
  logger,
  db,
  storage: new LocalFsStorage(config.storageDir),
  hostUsage: hostUsageProbe(config),
  ai: aiRegistry,
  jobs,
  // F6: PDF and Word extraction in a sandboxed worker thread (bundled next to this file, or from source in development).
  documentExtractor: nodeDocumentExtractor({
    workerUrl: import.meta.url.endsWith('.ts') ? new URL('./library/extract-worker.ts', import.meta.url) : new URL('./extract-worker.js', import.meta.url),
  }),
  // The socket address reported by Node, never a client-supplied forwarding header.
  clientIp: (c) => (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? null,
  // One origin: serve the built PWA too when WEB_DIST_DIR is set (otherwise Vite serves it and proxies /api).
  ...(config.webDistDir ? { staticAssets: nodeStaticAssets(config.webDistDir) } : {}),
  // R6: proactive checks on a timer inside this process (0 minutes: on request only).
  ...(config.proactiveIntervalMinutes > 0 ? { proactiveScheduler: { intervalMinutes: config.proactiveIntervalMinutes } } : {}),
};

const server = serve({ fetch: createApp(services).fetch, port: config.port, hostname: config.host }, (info) => {
  logger.info('api listening', { host: info.address, port: info.port, env: config.env, database: config.databasePath, appOrigin: config.appOrigin, servesWeb: Boolean(config.webDistDir) });
});

// Housekeeping (V13): remove session rows that can never authenticate again. Hourly; never keeps the process alive.
const SESSION_CLEANUP_MS = 60 * 60_000;
const cleanup = setInterval(() => {
  purgeExpiredSessions(db, config.session, new Date())
    .then((removed) => { if (removed > 0) logger.info('expired sessions removed', { removed }); })
    .catch((error: unknown) => logger.warn('expired session cleanup failed', { err: error }));
}, SESSION_CLEANUP_MS);
cleanup.unref();

// R6: background work for the bound owner (scheduled source checks when turned on, then reminders and alerts). Once
// shortly after start (catching up what was missed while the server was down), then every interval. Never overlaps;
// a failure is logged and the next tick runs; a hung tick is given up on so later ones still run.
const proactive =
  config.proactiveIntervalMinutes > 0
    ? startProactiveScheduler({
        intervalMs: config.proactiveIntervalMinutes * 60_000,
        logger,
        run: async () => {
          const result = await backgroundTick({ db, auditKeys: config.auditKeys, forcedOff: config.emergencyDisabled }, new Date());
          for (const error of result.errors) logger.warn('background check part failed', { error });
        },
      })
    : null;

async function shutdown(signal: string) {
  logger.info('shutting down', { signal });
  clearInterval(cleanup);
  proactive?.stop();
  server.close();
  await jobs.idle();
  await db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
