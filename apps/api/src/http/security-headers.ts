// The security headers of the F2.2 one-origin model (F2 v2.1 §4, v2.2 §2). One source of truth for the API, the
// Node static server and the Worker's static assets; every value is asserted by tests and by the browser tests.

/**
 * Production CSP for the PWA (HTML and static assets). No 'unsafe-inline' and no 'unsafe-eval' anywhere; no data:,
 * blob: or external origins; no worker-src or font-src until something needs them (and an owner approves the change).
 */
export const HTML_CSP_DIRECTIVES = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  // Adopted under v2.1 §4's condition: the production browser test passes with it enforced (no DOM-XSS sink is used).
  "require-trusted-types-for 'script'",
] as const;
export const HTML_CSP = HTML_CSP_DIRECTIVES.join('; ');

/** API JSON responses are never rendered as documents. */
export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

/** Every powerful feature is off. Microphone stays () until the separately approved voice phase changes it. */
export const PERMISSIONS_POLICY =
  'microphone=(), camera=(), geolocation=(), display-capture=(), usb=(), serial=(), bluetooth=(), payment=(), interest-cohort=()';

/** Headers on every response (API, static and errors). */
export const COMMON_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': PERMISSIONS_POLICY,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Legacy equivalents of frame-ancestors 'none' and of the previous Hono secureHeaders() defaults, kept so no
  // protection the API already had is dropped.
  'X-Frame-Options': 'DENY',
  'X-DNS-Prefetch-Control': 'off',
  'X-Download-Options': 'noopen',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'Origin-Agent-Cluster': '?1',
  'X-XSS-Protection': '0',
};

export type ResponseKind = 'api' | 'html';

/** Applies the full header set for the response kind, replacing any weaker value already present. */
export function applySecurityHeaders(headers: Headers, kind: ResponseKind): void {
  for (const [name, value] of Object.entries(COMMON_SECURITY_HEADERS)) headers.set(name, value);
  headers.set('Content-Security-Policy', kind === 'api' ? API_CSP : HTML_CSP);
  // API responses carry personal data and session state: never stored by the browser or any intermediary.
  if (kind === 'api') headers.set('Cache-Control', 'no-store');
}

/** Whether a request path belongs to the API (everything else is the PWA). */
export const isApiPath = (path: string): boolean => path === '/api' || path.startsWith('/api/');
