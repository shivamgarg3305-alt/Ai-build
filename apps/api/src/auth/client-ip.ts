/**
 * Normalises a client address for the per-IP throttle key. IPv4 is used as is (IPv4-mapped IPv6 is unwrapped);
 * IPv6 is reduced to its /64 prefix, because one subscriber usually controls a whole /64. Anything unparseable
 * collapses into a single shared "unknown" bucket (fail safe: it is throttled together, never exempt).
 *
 * The address must come from the runtime (the socket on Node, CF-Connecting-IP on Cloudflare), never from
 * client-controlled headers such as X-Forwarded-For.
 */
export function normaliseClientIp(raw: string | null | undefined): string {
  if (!raw) return 'unknown';
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) ip = mapped[1]!;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return ip.split('.').every((o) => Number(o) <= 255) ? ip : 'unknown';
  if (!/^[0-9a-f:]+$/.test(ip) || !ip.includes(':')) return 'unknown';
  const [head = '', tail] = ip.split('::');
  if (ip.split('::').length > 2) return 'unknown';
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < (tail === undefined ? 0 : 1) || (tail === undefined && left.length !== 8)) return 'unknown';
  const groups = [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return 'unknown';
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
