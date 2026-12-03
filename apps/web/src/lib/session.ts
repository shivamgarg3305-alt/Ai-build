// F2.2: the session lives ONLY in the HttpOnly __Host-pappu_session cookie, set and cleared by the server. This app
// never sees, stores or sends a token itself: nothing about the session is in web storage or in any cookie that page
// script can read, so script running on the page cannot steal it. What remains here is the sign-out signal.

type Listener = () => void;
const listeners = new Set<Listener>();

/** Called when the server says the session is gone (401), so the UI can return to the sign-in screen. */
export function onUnauthorized(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function notifyUnauthorized(): void {
  for (const listener of listeners) listener();
}
