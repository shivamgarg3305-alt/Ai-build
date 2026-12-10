import type { FamilyContext } from './family/accounts';
import type { Logger } from './logger';

export interface AuthContext {
  sessionId: string;
  userId: string;
  /** When the password was last proved on this session (ms since epoch; 0 when unknown, which never counts as recent). */
  authTime: number;
  /** The session's absolute expiry (ISO 8601). */
  expiresAt: string;
  /** The rotation lineage this session belongs to (migration 0007): unchanged by every rotation. */
  lineageId: string;
  /** The trusted device this session was created on (F2.3), or null. */
  deviceId: string | null;
}

/** Typed per-request variables available through c.get(...). */
export type AppEnv = {
  Variables: {
    requestId: string;
    logger: Logger;
    auth?: AuthContext;
    /** Family legacy: a FAMILY member's session (requireFamily). Never owner authority; never set with `auth`. */
    family?: FamilyContext;
  };
};
