// Tiny event bus + fetch wrapper for the player's user-gated requests
// (design §8.2). A 401 from a user route tells the auth provider to re-check
// the session once; it never reloads the page and never retries the request,
// so a dead session cannot cause a request loop.

type Listener = () => void;
const listeners = new Set<Listener>();
let pending = false;
let lastNotified = 0;
const DEBOUNCE_MS = 2000;

/** Thrown by userFetch when the server says a login is required. */
export class LoginRequiredError extends Error {
  constructor() {
    super("login_required");
    this.name = "LoginRequiredError";
  }
}

export function onUnauthorized(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Notify listeners at most once per debounce window. */
export function notifyUnauthorized(now: number = Date.now()): void {
  if (pending || now - lastNotified < DEBOUNCE_MS) return;
  pending = true;
  lastNotified = now;
  queueMicrotask(() => {
    pending = false;
    for (const fn of [...listeners]) fn();
  });
}

/** Test hook: forget debounce state. */
export function resetUnauthorizedForTests(): void {
  pending = false;
  lastNotified = 0;
  listeners.clear();
}

/**
 * fetch for player routes behind the login wall (/api/settings, /api/settings2,
 * /util/selection-export, /audio/** peaks). A 401 raises the unauthorized event
 * and throws LoginRequiredError; any other response is returned untouched.
 */
export async function userFetch(input: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, { credentials: "same-origin", ...init });
  if (res.status === 401) {
    notifyUnauthorized();
    throw new LoginRequiredError();
  }
  return res;
}
