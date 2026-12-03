// F7 service worker registration and safe updates (docs/CROSS_DEVICE.md).
//
// The page's CSP has `require-trusted-types-for 'script'`, which makes the worker script URL a Trusted Types sink: the
// URL is passed through a policy that accepts exactly '/sw.js' and nothing else. A new worker never takes over by
// itself: it waits, the page shows "A new version is ready", and only the owner's tap posts SKIP_WAITING and reloads.

const SCRIPT = '/sw.js';

interface TrustedTypePolicyLike { createScriptURL(input: string): unknown }
interface TrustedTypesLike { createPolicy(name: string, rules: { createScriptURL(input: string): string }): TrustedTypePolicyLike }

let policy: TrustedTypePolicyLike | null = null;

/** The worker script URL, as a TrustedScriptURL where Trusted Types exist. Any other URL is refused. */
export function workerScriptUrl(url: string = SCRIPT, scope: { trustedTypes?: TrustedTypesLike } = globalThis as never): string {
  if (url !== SCRIPT) throw new TypeError('Only the EVIE service worker may be registered');
  const tt = scope.trustedTypes;
  if (!tt) return url;
  policy ??= tt.createPolicy('evie-service-worker', {
    createScriptURL: (input) => {
      if (input !== SCRIPT) throw new TypeError('Only the EVIE service worker may be registered');
      return input;
    },
  });
  return policy.createScriptURL(url) as string; // a TrustedScriptURL, accepted by register()
}

type Listener = (ready: boolean) => void;
const listeners = new Set<Listener>();
let waiting: ServiceWorker | null = null;
let reloading = false;

const setWaiting = (worker: ServiceWorker | null) => {
  waiting = worker;
  for (const listener of listeners) listener(worker !== null);
};

/** Subscribes to "a new version is installed and waiting". */
export function onUpdateReady(listener: Listener): () => void {
  listeners.add(listener);
  listener(waiting !== null);
  return () => listeners.delete(listener);
}

/** The owner chose to update: the waiting worker takes over, then the page reloads once. */
export function applyUpdate(): void {
  if (!waiting) return;
  reloading = true;
  waiting.postMessage({ type: 'SKIP_WAITING' });
}

export async function registerServiceWorker(container: ServiceWorkerContainer | undefined = navigator.serviceWorker, reload: () => void = () => location.reload()): Promise<void> {
  if (!container) return; // no service worker support: the app still works, online only
  container.addEventListener('controllerchange', () => {
    if (reloading) {
      reloading = false;
      reload();
    }
  });
  const registration = await container.register(workerScriptUrl(), { scope: '/', updateViaCache: 'none' });
  const track = (worker: ServiceWorker | null) => {
    if (!worker) return;
    const check = () => {
      // "installed" with an existing controller is an UPDATE waiting; without one it is the first install.
      if (worker.state === 'installed' && container.controller) setWaiting(worker);
    };
    worker.addEventListener('statechange', check);
    check();
  };
  track(registration.waiting);
  track(registration.installing);
  registration.addEventListener('updatefound', () => track(registration.installing));
  // Look for a new version whenever the app comes back to the foreground (a reopened installed app included).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') registration.update().catch(() => undefined);
  });
}

/** Test seam. */
export function resetPwaForTests(): void {
  listeners.clear();
  waiting = null;
  reloading = false;
  policy = null;
}
