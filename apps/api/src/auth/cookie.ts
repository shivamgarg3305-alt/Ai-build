import { FAMILY_COOKIE, SESSION_COOKIE } from '@assistant/shared';

/**
 * The session cookie, with the approved F2.2 attributes:
 *   __Host- prefix   the browser accepts it only with Secure, Path=/ and NO Domain attribute (host-only, no subdomains)
 *   HttpOnly         unreadable by any script on the page
 *   Secure           sent only over HTTPS (browsers also treat http://localhost as secure, for local development)
 *   SameSite=Strict  never sent on requests initiated by another site
 *   Max-Age          the session's remaining ABSOLUTE lifetime; the server enforces idle and absolute expiry itself
 */
export function sessionCookie(token: string, expiresAt: string, now: Date): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1000));
  return `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

/** Deletes the cookie in the browser (same name and attributes, Max-Age=0). */
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

/**
 * Reads the session token from a Cookie header. Only the exact cookie name counts. If the name appears more than once
 * (for example a cookie injected for a parent domain), the request is treated as carrying NO session: an ambiguous
 * credential is never guessed at.
 */
export function readSessionToken(cookieHeader: string | null | undefined): string | null {
  return readCookie(cookieHeader, SESSION_COOKIE);
}

function readCookie(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const values: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) values.push(part.slice(at + 1).trim());
  }
  return values.length === 1 && values[0] ? values[0] : null;
}

/**
 * Family legacy: the family session cookie, with the same attributes as the owner's but its OWN name. Owner routes
 * read only SESSION_COOKIE and family routes only FAMILY_COOKIE, so neither credential is ever accepted for the other.
 */
export function familyCookie(token: string, expiresAt: string, now: Date): string {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1000));
  return `${FAMILY_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}
export const clearedFamilyCookie = () => `${FAMILY_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;
/** The family token (same duplicate-name rule as the owner's). */
export const readFamilyToken = (cookieHeader: string | null | undefined) => readCookie(cookieHeader, FAMILY_COOKIE);
