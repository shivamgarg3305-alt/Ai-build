import type { DeletionJournal } from './journal/deletion-journal';
import type { Context } from 'hono';
import type { AppEnv } from './app-env';
import type { AppConfig } from './env';
import type { Logger } from './logger';
import type { Database } from './db/types';
import type { ObjectStorage } from './storage/types';
import type { AiProviderRegistry } from './ai/registry';
import type { JobQueue } from './jobs/types';

/** Everything the HTTP layer depends on. Entry points assemble it; tests substitute parts. */
export interface Services {
  config: AppConfig;
  logger: Logger;
  db: Database;
  /** Absent where no storage adapter exists (currently: the Cloudflare Worker entry). */
  storage?: ObjectStorage;
  ai: AiProviderRegistry;
  jobs: JobQueue;
  /**
   * The client's network address as the RUNTIME reports it (Node: the socket; Workers: CF-Connecting-IP). Never a
   * client-controlled header such as X-Forwarded-For. Absent or null: every client shares one throttle bucket.
   */
  clientIp?: (c: Context<AppEnv>) => string | null | undefined;
  /**
   * The built PWA, served from the same origin as the API (F2.2). Node: files from WEB_DIST_DIR; Workers: the static
   * assets binding. Returns the asset, index.html for a client-side route, or a 404. Absent: API only (development,
   * where Vite serves the app and proxies /api, so the browser still sees one origin).
   */
  staticAssets?: (request: Request) => Promise<Response>;
  /** The deletion journal (docs/ENCRYPTION.md section 12). Absent or null: unavailable, so deletion is refused. */
  deletionJournal?: DeletionJournal | null;
  /** R4: the host's probe for continuity status (Node: file sizes and backup sets). Absent: not measurable here. */
  hostUsage?: () => Promise<import('./continuity/status').HostUsage>;
  /** R6: the in-process proactive scheduler, when the entry point runs one (Node). Absent: checks run on request only. */
  proactiveScheduler?: { intervalMinutes: number };
  /** F6: PDF and Word text extraction (Node: a sandboxed worker thread). Absent: such imports are refused. */
  documentExtractor?: import('./library/extract').DocumentExtractor;
  /** Clock for authentication decisions (tests substitute it to move time). Defaults to the system clock. */
  now?: () => Date;
}

export const nowOf = (services: Services): Date => services.now?.() ?? new Date();
