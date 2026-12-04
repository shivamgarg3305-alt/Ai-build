// Cloudflare Workers entry point (D1 database). Imports nothing Node-specific.
import { AiProviderRegistry } from './ai/registry';
import { registerAiProviders } from './ai/setup';
import { createApp } from './app';
import { purgeExpiredSessions } from './auth/sessions';
import { D1Adapter, type D1DatabaseLike } from './db/d1';
import { DeletionJournal } from './journal/deletion-journal';
import { loadConfig } from './env';
import { InProcessJobRunner } from './jobs/in-process';
import { createLogger } from './logger';

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

interface WorkerEnv {
  DB: D1DatabaseLike;
  /** The deletion journal's separate D1 database (docs/ENCRYPTION.md section 12; unverified). */
  DELETION_JOURNAL_DB?: D1DatabaseLike;
  /** Workers Static Assets (wrangler.toml [assets]): the built PWA on the same origin as the API. */
  ASSETS?: AssetsBinding;
  [key: string]: unknown;
}

let app: ReturnType<typeof createApp> | undefined;

function getApp(env: WorkerEnv) {
  if (!app) {
    // The same PBKDF2 policy as every other runtime. If the platform refuses a derivation, authentication fails
    // loudly (503 authentication_unavailable, logged); the iteration count is never lowered automatically.
    const config = loadConfig(env);
    const logger = createLogger({ level: config.logLevel, bindings: { service: 'api' } });
    if (config.deviceKeysEphemeral) logger.warn('DEVICE_KEYS is not set (NODE_ENV=test only): using a per-process key; trusted devices will not survive a restart');
    if (config.auditKeysEphemeral) logger.warn('AUDIT_KEYS is not set (NODE_ENV=test only): using a per-instance key; the audit history will not verify after a restart');
    if (config.throttleKeysEphemeral) logger.warn('THROTTLE_KEYS is not set (NODE_ENV=test only): using a per-instance key; throttle state will not survive restarts');
    const ai = new AiProviderRegistry();
    registerAiProviders(ai, config);
    app = createApp({
      config,
      logger,
      db: new D1Adapter(env.DB),
      // The deletion journal's own D1 database (UNVERIFIED on Cloudflare). Without it, deletion is refused.
      deletionJournal: env.DELETION_JOURNAL_DB && config.deletionJournal.keys.length > 0 ? new DeletionJournal(new D1Adapter(env.DELETION_JOURNAL_DB), config.deletionJournal.keys) : null,
      ai,
      jobs: new InProcessJobRunner(logger),
      // Set by Cloudflare's edge; a client cannot override it.
      clientIp: (c) => c.req.header('cf-connecting-ip') ?? null,
      // run_worker_first = true routes every request through this Worker, so the PWA gets the same security headers
      // as the API (createApp adds them). Asset lookup and the SPA fallback are the binding's own behaviour.
      ...(env.ASSETS ? { staticAssets: (request: Request) => env.ASSETS!.fetch(request) } : {}),
    });
  }
  return app;
}

export default {
  fetch(request: Request, env: WorkerEnv): Response | Promise<Response> {
    return getApp(env).fetch(request);
  },
  // Housekeeping (V13), run by the cron in wrangler.toml: remove session rows that can never authenticate again.
  // (Not executed on Cloudflare; verified locally only.)
  async scheduled(_event: unknown, env: WorkerEnv): Promise<void> {
    const config = loadConfig(env);
    await purgeExpiredSessions(new D1Adapter(env.DB), config.session, new Date());
  },
};
