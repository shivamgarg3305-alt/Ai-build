// Node only: serves the built PWA from the same origin as the API (F2.2 one-origin model, self-hosted). The Worker
// uses the Cloudflare static-assets binding instead. Security headers are added by createApp, not here.
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

/**
 * Returns a handler that maps a request path to a file inside `root`:
 *  - an existing file is served (only files with a known type; never directories, dotfiles or anything outside root);
 *  - a path WITHOUT an extension is a client-side route and gets index.html;
 *  - anything else is a plain 404.
 * Hashed files under /assets/ are cached for a year; index.html and everything else must revalidate.
 */
export function nodeStaticAssets(root: string): (request: Request) => Promise<Response> {
  const base = resolve(root);
  const file = async (path: string): Promise<{ body: Buffer; type: string } | null> => {
    const target = resolve(base, `.${path}`);
    if (target !== base && !target.startsWith(base + sep)) return null; // traversal
    if (target.split(sep).some((part) => part.startsWith('.') && part.length > 1)) return null; // dotfiles
    const type = TYPES[extname(target).toLowerCase()];
    if (!type) return null;
    try {
      if (!(await stat(target)).isFile()) return null;
      return { body: await readFile(target), type };
    } catch {
      return null;
    }
  };

  return async (request) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response('Bad request', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    if (path.includes('\0')) return new Response('Bad request', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    const head = request.method === 'HEAD';
    // Dot segments (".env", "..", ".git/...") are never a file to serve nor a client-side route.
    if (path.split('/').some((segment) => segment.startsWith('.'))) {
      return new Response(head ? null : 'Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    const direct = path.endsWith('/') ? null : await file(path);
    const hit = direct ?? (extname(path) === '' ? await file('/index.html') : null);
    if (!hit) return new Response(head ? null : 'Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    const immutable = direct !== null && path.startsWith('/assets/');
    return new Response(head ? null : new Uint8Array(hit.body), {
      status: 200,
      headers: {
        'content-type': hit.type,
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      },
    });
  };
}
