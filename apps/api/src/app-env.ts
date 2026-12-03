import type { Logger } from './logger';

export interface AuthContext {
  sessionId: string;
  userId: string;
  /** When the password was last proved on this session (ms since epoch; 0 when unknown, which never counts as recent). */
  authTime: number;
  /** The session's absolute expiry (ISO 8601). */
  expiresAt: string;
}

/** Typed per-request variables available through c.get(...). */
export type AppEnv = {
  Variables: {
    requestId: string;
    logger: Logger;
    auth?: AuthContext;
  };
};
